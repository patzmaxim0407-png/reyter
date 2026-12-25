/* ============================================================
   REYTER — Cloudflare Worker: листи покупцям (Resend)
   та сповіщення магазину (Telegram)
   ------------------------------------------------------------
   Навіщо: Resend не приймає запити напряму з браузера (немає
   CORS), а ключ Resend і токен Telegram-бота в коді сайту міг
   би прочитати будь-хто. Воркер тримає їх у себе і сам збирає
   і лист, і повідомлення з даних замовлення — тому надіслати
   через нього щось стороннє неможливо.

   Як розгорнути — див. README.md у цій же папці.
   Змінні оточення (Settings → Variables and Secrets):
     RESEND_KEY  — ключ Resend (Secret)
     MAIL_FROM   — відправник, напр. REYTER <orders@reyter.men>
     MAIL_BCC    — (необовʼязково) пошта магазину для копії
     TG_TOKEN    — токен Telegram-бота від @BotFather (Secret)
     TG_CHAT     — Chat ID отримувачів, кілька — через кому
     ADMIN_KEY   — (необовʼязково) пароль для службових запитів
                   з адмінки: перевірка стану, пошук чатів, тест.
                   Для сертифікатів ОБОВʼЯЗКОВИЙ: без нього їх
                   список і зміни закриті для всіх
     MONO_TOKEN  — токен еквайрингу Monobank (Secret). Дає право
                   виставляти рахунки й повертати гроші, тож у
                   браузер не потрапляє ніколи
     META_CAPI_TOKEN — токен Meta Conversions API (Secret)
     CAPI_PENDING — KV binding для короткого збереження контексту
                    покупки до підписаного webhook Monobank. Там же
                    (префікс mk-plan:) — поля запланованих
                    розсилок, щоб їх можна було змінити
     GIFTS       — Durable Object binding: реєстр подарункових
                   сертифікатів (gifts.js). Немає його — не
                   працюють лише сертифікати, решта як завжди
     ALLOW_ORIGIN— (необовʼязково) домени, з яких дозволені запити.
                   Кілька — через кому. За замовчуванням
                   https://reyter.men та https://admin.reyter.men
   ============================================================ */

const BLUE = '#014AAD';
const INK = '#062B5C';
const LOGO = 'https://reyter.men/assets/images/Logo1.png';
const BODY_MAX = 64 * 1024;
const TG_LIMIT = 3900; // Telegram обриває повідомлення на 4096

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* Обрізаємо все, що приходить ззовні, щоб лист не роздували */
function clip(s, max) {
  /* Емодзі — це два знаки. Половину Telegram не приймає зовсім, і
     новина з кодом не дійшла б ніколи. */
  return String(s == null ? '' : s).slice(0, max).replace(/[\ud800-\udbff]$/, '');
}

/* Те саме, але одним рядком. У повідомленні магазину рядки — це
   наші слова: з переносом покупець домалював би в ньому своє
   «сплачено». Тому геть і керівні знаки, і ті, що перевертають
   напрям письма, і половини емодзі. Нерозривний пробіл у «1 500 грн»
   лишаємо. Двійник — line у gifts.js, однаковість стереже
   worker.test.mjs. */
const DIRT = /(?:[^\S\u00a0\u202f]|[\p{Cc}\p{Cs}\p{Bidi_Control}])+/gu;
function flat(s, max) {
  return clip(clip(s, max * 4).replace(DIRT, ' ').trim(), max);
}
/** «≈94 грн» із сайту → 94. Лист про купівлю йде справжній покупниці,
 *  а надіслати цей запит може кожен, хто вгадав номер: у наші слова
 *  пускаємо число, а не чужий рядок із «реквізитами». Не знав сайт і
 *  суми — рівно одне з двох речень, і друкуємо все одно своє. */
const TARIFF = ['за тарифом перевізника', 'at the carrier’s rate'];
function laterSum(s) {
  if (TARIFF.includes(flat(s, 60))) return -1;
  const m = /^≈\s?(?:UAH\s(\d[\d\s]{0,4})|(\d[\d\s]{0,4})\sгрн\.?)$/.exec(flat(s, 30));
  return m ? Number((m[1] || m[2]).replace(/\s/g, '')) : 0;
}
const quoted = (comment) => '💬 Коментар покупця: «' + flat(comment, 500) + '»';

/* say — наше слово про сертифікат. Окремо від d, бо d диктує браузер. */
function letterHTML(d, say) {
  const en = d.lang === 'en';

  const T = en ? {
    hi: 'Hello',
    got: 'We have received your order — thank you 💙',
    items: 'Your order', total: 'Total', delivery: 'Delivery',
    goods: 'Items', discount: 'Discount', shippingCost: 'Shipping',
    next: 'Our manager will contact you shortly to confirm the order. You can track its status in your account.',
    confirm: 'We will contact you via',
    later: (sum) => 'Delivery (≈' + sum + ') is paid at the branch on pickup',
    laterTariff: 'Delivery is paid at the branch on pickup, at the carrier’s rate',
    gift: 'Gift card', due: 'To pay', dueCard: 'To pay online by card', left: 'Left on the gift card',
    giftGot: 'We have received your gift card order — thank you 💙',
    giftNext: 'As soon as the payment goes through, we will prepare the gift card and our manager will send it.',
    giftPaid: 'Payment received. Our manager will send the gift card.',
    buyCheck: 'Our manager will confirm the amount and the recipient’s details.',
    giftCheck: 'We are checking the gift card. Our manager will confirm the amount due.',
    giftNominal: 'Amount', giftName: 'Made out to', giftTo: 'Where to',
    track: 'Track my order', slogan: 'Character is REYTER!'
  } : {
    hi: 'Вітаємо',
    got: 'Ми отримали ваше замовлення — дякуємо 💙',
    items: 'Ваше замовлення', total: 'Разом', delivery: 'Доставка',
    goods: 'Товари', discount: 'Знижка', shippingCost: 'Доставка',
    next: 'Найближчим часом менеджер звʼяжеться з вами для підтвердження. Статус замовлення можна відстежувати у своєму кабінеті.',
    confirm: 'Звʼяжемось із вами через',
    later: (sum) => 'Доставку (≈' + sum + ') оплатите у відділенні при отриманні',
    laterTariff: 'Доставку оплатите у відділенні при отриманні — за тарифом перевізника',
    gift: 'Сертифікат', due: 'До сплати', dueCard: 'Доплата карткою онлайн', left: 'На сертифікаті лишиться',
    giftGot: 'Ми отримали ваше замовлення на подарунковий сертифікат — дякуємо 💙',
    giftNext: 'Щойно оплата пройде, ми оформимо сертифікат, і менеджер його надішле.',
    giftPaid: 'Оплату отримано, менеджер надішле сертифікат.',
    buyCheck: 'Суму й дані отримувача підтвердить менеджер.',
    giftCheck: 'Сертифікат перевіряємо, суму до сплати підтвердить менеджер.',
    giftNominal: 'Номінал', giftName: 'На імʼя', giftTo: 'Куди',
    track: 'Відстежити замовлення', slogan: 'Характер — це REYTER!'
  };

  /* Код у листі не згадуємо ніде: листи пересилають, а код — це
     гроші. */
  const buy = d.giftBuy && typeof d.giftBuy === 'object' ? d.giftBuy : null;
  const gift = !buy && d.gift && typeof d.gift === 'object' ? d.gift : null;
  /* «До сплати 0 грн» обіцяє більше, ніж є, коли доставку людина ще
     платитиме сама. */
  const later = !d.shipping && (gift || (buy && buy.kind === 'print')) ? laterSum(d.shipLater) : 0;

  const siteUrl = 'https://reyter.men/' + (en ? '?lang=en' : '');

  const rows = (d.items || []).slice(0, 50).map((i) =>
    '<tr>' +
      '<td style="padding:10px 0;border-bottom:1px solid #eeeeee;font-size:14px;color:#171b26">' +
        esc(clip(i.name, 120)) +
        (i.size ? ' <span style="color:#6e6a5e">· ' + esc(clip(i.size, 20)) + '</span>' : '') +
        // категорія: у каталозі трапляються однакові назви
        (i.category
          ? '<br><span style="color:#6e6a5e;font-size:12px">' + esc(clip(i.category, 60)) + '</span>'
          : '') +
        // склад комплекту: що саме й у яких розмірах
        ((i.parts || []).length
          ? '<br><span style="color:#6e6a5e;font-size:12px">' +
              i.parts.slice(0, 10).map((x) => '· ' + esc(clip(x, 80))).join('<br>') +
            '</span>'
          : '') +
        '<br><span style="color:#6e6a5e;font-size:12px">× ' + (Number(i.qty) || 1) + '</span>' +
      '</td>' +
      '<td style="padding:10px 0;border-bottom:1px solid #eeeeee;font-size:14px;font-weight:700;' +
        'text-align:right;white-space:nowrap;color:#171b26">' + esc(clip(i.sum, 40)) + '</td>' +
    '</tr>'
  ).join('');

  /* Розклад суми. Показуємо лише коли є що пояснювати: без знижки
     й доставки рядок «Товари» просто дублював би «Разом». */
  const sumRow = (label, value) =>
    '<tr>' +
      '<td style="padding:7px 0 0;font-size:14px;color:#6e6a5e">' + label + '</td>' +
      '<td style="padding:7px 0 0;font-size:14px;text-align:right;white-space:nowrap;color:#6e6a5e">' +
        value + '</td>' +
    '</tr>';

  const hasBreakdown = !!(d.discount || d.shipping);

  const sums =
    (hasBreakdown
      ? sumRow(T.goods, esc(clip(d.subtotal || d.total, 40))) +
        (d.discount
          ? sumRow(
              T.discount +
                (d.promoCode ? ' · <strong>' + esc(clip(d.promoCode, 30)) + '</strong>' : ''),
              '−' + esc(clip(d.discount, 30)))
          : '') +
        (d.shipping ? sumRow(T.shippingCost, esc(clip(d.shipping, 30))) : '')
      : '') +
    (buy && !d.total ? '' : '<tr>' +
      '<td style="padding:12px 0 0;' + (hasBreakdown ? 'border-top:1px solid #eeeeee;' : '') +
        'font-size:16px;font-weight:800;color:' + INK + '">' + T.total + '</td>' +
      '<td style="padding:12px 0 0;' + (hasBreakdown ? 'border-top:1px solid #eeeeee;' : '') +
        'font-size:18px;font-weight:800;text-align:right;white-space:nowrap;color:' + INK + '">' +
        esc(clip(d.total, 40)) + '</td>' +
    '</tr>') +
    (gift
      ? sumRow(T.gift, '−' + esc(clip(gift.off, 30))) +
        // «до сплати» поруч із «доставку оплатите у відділенні» читалось як «там і заплачу»
        sumRow('<strong>' + (/[1-9]/.test(gift.due) ? T.dueCard : T.due) + '</strong>', '<strong>' + esc(clip(gift.due, 30)) + '</strong>') +
        (gift.left ? sumRow(T.left, esc(clip(gift.left, 30))) : '')
      : '');

  const giftBox = (label, value) =>
    value ? '<strong>' + label + ':</strong> ' + esc(clip(value, 300)) + '<br>' : '';

  /* Довга пошта отримувача — одне слово без пробілів, і лист
     розсунувся б за край телефона. */
  const wrap = buy ? ';overflow-wrap:anywhere;word-break:break-word' : '';

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif' + wrap + '">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden' +
          (buy ? ';table-layout:fixed' : '') + '">' +

        '<tr><td style="background:' + BLUE + ';padding:30px 24px;text-align:center">' +
          '<img src="' + LOGO + '" alt="REYTER" width="190" ' +
            'style="display:block;margin:0 auto;max-width:190px;height:auto">' +
        '</td></tr>' +

        '<tr><td style="padding:30px 26px 8px">' +
          '<p style="margin:0 0 6px;font-size:16px;color:#171b26">' +
            T.hi + (d.name ? ', <strong>' + esc(clip(d.name, 80)) + '</strong>' : '') + '!' +
          '</p>' +
          '<p style="margin:0 0 18px;font-size:15px;color:#6e6a5e">' + (buy ? T.giftGot : T.got) + '</p>' +
          '<div style="display:inline-block;background:rgba(1,74,173,.08);' +
            'border:1px solid rgba(1,74,173,.2);border-radius:999px;padding:8px 16px;' +
            'font-size:15px;font-weight:700;color:' + BLUE + '">№ ' + esc(clip(d.orderNum, 40)) + '</div>' +
        '</td></tr>' +

        '<tr><td style="padding:18px 26px 0">' +
          '<p style="margin:0 0 4px;font-size:12px;font-weight:700;letter-spacing:.08em;' +
            'text-transform:uppercase;color:#6e6a5e">' + T.items + '</p>' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">' + rows + '</table>' +
          '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">' +
            sums +
          '</table>' +
          (later
            ? '<p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#6e6a5e">' + esc(later > 0 ? T.later(uah(later, d.lang)) : T.laterTariff) + '</p>'
            : '') +
          (T[say]
            ? '<p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#6e6a5e">' + T[say] + '</p>'
            : '') +
          (d.note
            ? '<p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#6e6a5e">' + esc(clip(d.note, 200)) + '</p>'
            : '') +
        '</td></tr>' +

        (buy && buy.nominal
          ? '<tr><td style="padding:18px 26px 0">' +
              '<div style="background:#fcf8f0;border-radius:12px;padding:14px 16px;font-size:14px;color:#171b26">' +
                giftBox(T.giftNominal, buy.nominal) + giftBox(T.giftName, buy.toName) + giftBox(T.giftTo, buy.toBuyer || buy.to) +
              '</div></td></tr>'
          : '') +

        (!buy && (d.delivery || d.confirm)
          ? '<tr><td style="padding:18px 26px 0">' +
              '<div style="background:#fcf8f0;border-radius:12px;padding:14px 16px;font-size:14px;color:#171b26">' +
                (d.delivery
                  ? '<strong>' + T.delivery + ':</strong> ' + esc(clip(d.delivery, 200))
                  : '') +
                (d.confirm
                  ? (d.delivery ? '<br>' : '') +
                    '<strong>' + T.confirm + ':</strong> ' + esc(clip(d.confirm, 120))
                  : '') +
              '</div></td></tr>'
          : '') +

        '<tr><td style="padding:20px 26px 6px">' +
          '<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#6e6a5e">' + (!buy ? T.next : buy.paid ? T.giftPaid : T.giftNext) + '</p>' +
          '<a href="' + siteUrl + '" style="display:inline-block;background:' + BLUE + ';color:#ffffff;' +
            'text-decoration:none;font-size:15px;font-weight:700;padding:13px 26px;border-radius:999px">' +
            T.track + '</a>' +
        '</td></tr>' +

        '<tr><td style="padding:26px 24px;background:' + INK + ';text-align:center">' +
          '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#ffffff">' + T.slogan + '</p>' +
          '<p style="margin:0;font-size:12px">' +
            '<a href="' + siteUrl + '" style="color:#ffffff;text-decoration:none">reyter.men</a>' +
            ' &nbsp;·&nbsp; ' +
            '<a href="https://www.instagram.com/reyter.ua/" style="color:#ffffff;text-decoration:none">Instagram</a>' +
          '</p>' +
        '</td></tr>' +

      '</table>' +
    '</div>'
  );
}

/* Лист із персональним промокодом */
function promoHTML(d) {
  const en = d.lang === 'en';
  const T = en ? {
    hi: 'Hello',
    lead: 'Here is your personal promo code 🎁',
    use: 'Enter it in the cart — the discount applies instantly.',
    terms: 'Terms', shop: 'Go shopping', slogan: 'Character is REYTER!'
  } : {
    hi: 'Вітаємо',
    lead: 'Ваш персональний промокод 🎁',
    use: 'Введіть його в кошику — знижка застосується одразу.',
    terms: 'Умови', shop: 'Перейти до покупок', slogan: 'Характер — це REYTER!'
  };

  const siteUrl = 'https://reyter.men/' + (en ? '?lang=en' : '');

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden">' +

        '<tr><td style="background:' + BLUE + ';padding:30px 24px;text-align:center">' +
          '<img src="' + LOGO + '" alt="REYTER" width="190" ' +
            'style="display:block;margin:0 auto;max-width:190px;height:auto">' +
        '</td></tr>' +

        '<tr><td style="padding:30px 26px 6px;text-align:center">' +
          '<p style="margin:0 0 6px;font-size:16px;color:#171b26">' +
            T.hi + (d.name ? ', <strong>' + esc(clip(d.name, 80)) + '</strong>' : '') + '!</p>' +
          '<p style="margin:0 0 22px;font-size:15px;color:#6e6a5e">' + T.lead + '</p>' +

          '<div style="display:inline-block;border:2px dashed ' + BLUE + ';border-radius:14px;' +
            'padding:16px 28px;background:rgba(1,74,173,.05)">' +
            '<div style="font-size:26px;font-weight:800;letter-spacing:.14em;color:' + BLUE + '">' +
              esc(clip(d.code, 30)) + '</div>' +
            '<div style="font-size:15px;font-weight:700;color:#15803d;margin-top:6px">−' +
              esc(clip(d.value, 24)) + '</div>' +
          '</div>' +
          '<p style="margin:18px 0 0;font-size:14px;color:#6e6a5e">' + T.use + '</p>' +
        '</td></tr>' +

        (d.terms
          ? '<tr><td style="padding:18px 26px 0">' +
              '<div style="background:#fcf8f0;border-radius:12px;padding:14px 16px;font-size:13px;color:#171b26">' +
                '<strong>' + T.terms + ':</strong> ' + esc(clip(d.terms, 400)) +
              '</div></td></tr>'
          : '') +

        '<tr><td style="padding:22px 26px 8px;text-align:center">' +
          '<a href="' + siteUrl + '" style="display:inline-block;background:' + BLUE + ';color:#ffffff;' +
            'text-decoration:none;font-size:15px;font-weight:700;padding:13px 30px;border-radius:999px">' +
            T.shop + '</a>' +
        '</td></tr>' +

        '<tr><td style="padding:26px 24px;background:' + INK + ';text-align:center">' +
          '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#ffffff">' + T.slogan + '</p>' +
          '<p style="margin:0;font-size:12px">' +
            '<a href="' + siteUrl + '" style="color:#ffffff;text-decoration:none">reyter.men</a>' +
          '</p>' +
        '</td></tr>' +

      '</table>' +
    '</div>'
  );
}


/* Лист «посилка вирушила»: номер накладної, посилання на
   відстеження в перевізника і в кабінеті магазину.

   Найдорожчий лист із усіх: саме його чекають найбільше, і саме
   він досі не надсилався взагалі — номер лишався в адмінці. */
function ttnHTML(d) {
  const en = d.lang === 'en';
  const T = en ? {
    hi: 'Hello',
    lead: 'Your parcel is on its way 📦',
    num: 'Tracking number',
    order: 'Order',
    trackNp: 'Track at the carrier',
    trackUs: 'Order status',
    note: 'The carrier updates the status within a few hours after handover.',
    slogan: 'Character is REYTER!'
  } : {
    hi: 'Вітаємо',
    lead: 'Ваша посилка вирушила 📦',
    num: 'Номер накладної',
    order: 'Замовлення',
    trackNp: 'Відстежити в перевізника',
    trackUs: 'Статус замовлення',
    note: 'Перевізник оновлює статус протягом кількох годин після передачі посилки.',
    slogan: 'Характер — це REYTER!'
  };

  const siteUrl = 'https://reyter.men/' + (en ? '?lang=en' : '');
  const ttn = clip(String(d.ttn || ''), 40);
  /* Номер просто в адресі, а не запитом: саме таку сторінку
     відкриває перевізник сьогодні. Стара форма з cargo_number
     веде на пошук, у якому людині доводиться шукати ще раз. */
  const carrierUrl = 'https://novaposhta.ua/tracking/' + encodeURIComponent(ttn);
  const ourUrl = 'https://reyter.men/' + (en ? 'en/' : '') + 'track';

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden">' +

        '<tr><td style="background:' + BLUE + ';padding:30px 24px;text-align:center">' +
          '<img src="' + LOGO + '" alt="REYTER" width="190" ' +
            'style="display:block;margin:0 auto;max-width:190px;height:auto">' +
        '</td></tr>' +

        '<tr><td style="padding:30px 26px 6px;text-align:center">' +
          '<p style="margin:0 0 6px;font-size:16px;color:#171b26">' +
            T.hi + (d.name ? ', <strong>' + esc(clip(d.name, 80)) + '</strong>' : '') + '!</p>' +
          '<p style="margin:0 0 22px;font-size:15px;color:#6e6a5e">' + T.lead + '</p>' +

          '<div style="display:inline-block;border:2px dashed ' + BLUE + ';border-radius:14px;' +
            'padding:16px 28px;background:rgba(1,74,173,.05)">' +
            '<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6e6a5e">' +
              T.num + '</div>' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:.06em;color:' + BLUE + '">' +
              esc(ttn) + '</div>' +
          '</div>' +

          (d.orderNum
            ? '<p style="margin:16px 0 0;font-size:14px;color:#6e6a5e">' +
                T.order + ' №' + esc(clip(String(d.orderNum), 40)) + '</p>'
            : '') +
          (d.delivery
            ? '<p style="margin:6px 0 0;font-size:14px;color:#6e6a5e">' +
                esc(clip(String(d.delivery), 200)) + '</p>'
            : '') +
        '</td></tr>' +

        '<tr><td style="padding:22px 26px 8px;text-align:center">' +
          '<a href="' + carrierUrl + '" style="display:inline-block;background:' + BLUE + ';color:#ffffff;' +
            'text-decoration:none;font-size:15px;font-weight:700;padding:13px 30px;border-radius:999px">' +
            T.trackNp + '</a>' +
          '<p style="margin:14px 0 0;font-size:13px">' +
            '<a href="' + ourUrl + '" style="color:' + BLUE + '">' + T.trackUs + '</a>' +
          '</p>' +
          '<p style="margin:14px 0 0;font-size:12px;color:#6e6a5e">' + T.note + '</p>' +
        '</td></tr>' +

        '<tr><td style="padding:26px 24px;background:' + INK + ';text-align:center">' +
          '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#ffffff">' + T.slogan + '</p>' +
          '<p style="margin:0;font-size:12px">' +
            '<a href="' + siteUrl + '" style="color:#ffffff;text-decoration:none">reyter.men</a>' +
          '</p>' +
        '</td></tr>' +

      '</table>' +
    '</div>'
  );
}

/* Лист «товар знову в наявності» для підписки
   «Повідомити, коли зʼявиться» */
function stockHTML(d) {
  const en = d.lang === 'en';
  const T = en ? {
    hi: 'Good news!',
    lead: 'The item you were waiting for is back in stock:',
    size: 'Size',
    cta: 'Buy now',
    note: 'Quantities are limited — popular sizes sell out fast.',
    slogan: 'Character is REYTER!'
  } : {
    hi: 'Гарні новини!',
    lead: 'Товар, на який ви чекали, знову в наявності:',
    size: 'Розмір',
    cta: 'Перейти до товару',
    note: 'Кількість обмежена — популярні розміри розбирають швидко.',
    slogan: 'Характер — це REYTER!'
  };

  const url = clip(d.url, 300) || 'https://reyter.men/';

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden">' +

        '<tr><td style="background:' + BLUE + ';padding:30px 24px;text-align:center">' +
          '<img src="' + LOGO + '" alt="REYTER" width="190" ' +
            'style="display:block;margin:0 auto;max-width:190px;height:auto">' +
        '</td></tr>' +

        '<tr><td style="padding:30px 26px 8px;text-align:center">' +
          '<p style="margin:0 0 6px;font-size:18px;font-weight:800;color:#171b26">' + T.hi + '</p>' +
          '<p style="margin:0 0 18px;font-size:15px;color:#6e6a5e">' + T.lead + '</p>' +
          (d.image
            ? '<img src="' + esc(clip(d.image, 400)) + '" alt="" width="180" ' +
                'style="display:block;margin:0 auto 14px;border-radius:12px;max-width:180px;height:auto">'
            : '') +
          '<p style="margin:0;font-size:17px;font-weight:800;color:' + INK + '">' +
            esc(clip(d.product, 120)) + '</p>' +
          (d.size
            ? '<p style="margin:6px 0 0;font-size:14px;color:#6e6a5e">' + T.size + ': <b>' + esc(clip(d.size, 20)) + '</b></p>'
            : '') +
        '</td></tr>' +

        '<tr><td style="padding:22px 26px 8px;text-align:center">' +
          '<a href="' + esc(url) + '" style="display:inline-block;background:' + BLUE + ';color:#ffffff;' +
            'text-decoration:none;font-size:15px;font-weight:700;padding:13px 30px;border-radius:999px">' +
            T.cta + '</a>' +
          '<p style="margin:14px 0 0;font-size:12px;color:#6e6a5e">' + T.note + '</p>' +
        '</td></tr>' +

        '<tr><td style="padding:26px 24px;background:' + INK + ';text-align:center">' +
          '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#ffffff">' + T.slogan + '</p>' +
          '<p style="margin:0;font-size:12px">' +
            '<a href="https://reyter.men/" style="color:#ffffff;text-decoration:none">reyter.men</a>' +
          '</p>' +
        '</td></tr>' +

      '</table>' +
    '</div>'
  );
}

/* ============================================================
   TELEGRAM
   Текст повідомлення воркер збирає сам із полів замовлення —
   довільний текст ззовні надіслати через нього не вийде.
   ============================================================ */

function tgChats(env) {
  return String(env.TG_CHAT || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/* Купівля сертифіката. Власник робить за цим повідомленням макет,
   тож номінал, імʼя й адреса стоять окремими рядками. unpaid — реєстр
   ще чекає на гроші; після оплати це «не оплачено» збрехало б. */
function giftOrderText(d, warn, unpaid) {
  const b = d.giftBuy;
  const online = b.kind === 'online';
  const L = [...(warn ? [warn] : []), '🎁 НОВИЙ СЕРТИФІКАТ №' + flat(d.orderNum, 40),
    ...(unpaid ? ['⏳ Не оплачено — код зʼявиться після оплати'] : []), ''];

  if (d.name) L.push('👤 ' + flat(d.name, 80));
  if (d.phone) L.push('📞 ' + flat(d.phone, 40));
  if (d.to) L.push('✉️ ' + flat(d.to, 120));

  L.push('', 'Номінал: ' + flat(b.nominal, 40), 'На імʼя: ' + flat(b.toName, 80));
  L.push((online ? '💻 Електронний → надіслати ' : '🖨 Друкований → ') + flat(b.to, 300));
  if (b.shipNote) L.push('Доставка: ' + flat(b.shipNote, 80));
  L.push('', '💰 Разом: ' + flat(d.total, 40));
  if (d.comment) L.push('', quoted(d.comment));
  return L.join('\n');
}

/* Магазин читає українською, хоч би якою мовою оформлювали: суми з
   англійського сайту приходять як «UAH 1 500». А перед «грн» сайт
   ставить звичайний пробіл, і рядок рвався б саме там. */
function shopWords(d) {
  const hrn = (v) => flat(v, 60).replace(/^([−-]?)\s*UAH\s*([\d\s]+)$/, (_, sign, n) => sign + uah(n.replace(/\s/g, '')))
    .replace(/(\d)\s+(?=(?:\d{3}\s+)*грн)/g, '$1\u00a0');
  return {
    ...d, total: hrn(d.total), subtotal: hrn(d.subtotal), discount: hrn(d.discount), shipping: hrn(d.shipping),
    items: (Array.isArray(d.items) ? d.items : []).map((i) => ({ ...i, sum: hrn(i && i.sum) }))
  };
}

/* wait — що сказати під сумами: із сертифіката ще не списано. */
function orderText(d, { warn = '', wait = '', unpaid = true, instead = [] } = {}) {
  if (d.giftBuy && typeof d.giftBuy === 'object') return giftOrderText(d, warn, unpaid);
  const L = warn ? [warn] : [];

  L.push('🛍 НОВЕ ЗАМОВЛЕННЯ №' + flat(d.orderNum, 40));
  if (instead.length) L.push('↪️ Замість ' + instead.map((n) => '№' + flat(n, 40)).join(', ') + ': якщо зʼявиться в адмінці, не відправляйте');
  if (d.source) L.push('Звідки: ' + flat(d.source, 40));
  L.push('');

  if (d.name) L.push('👤 ' + flat(d.name, 80));
  if (d.phone) L.push('📞 ' + flat(d.phone, 40));
  if (d.to) L.push('✉️ ' + flat(d.to, 120));
  if (d.delivery) L.push('📦 ' + flat(d.delivery, 200));
  if (d.confirm) L.push('☎️ Підтвердити: ' + flat(d.confirm, 120));

  L.push('');
  (d.items || []).slice(0, 50).forEach((i) => {
    L.push('• ' + flat(i.name, 120) +
      (i.category ? ' — ' + flat(i.category, 60) : '') +
      (i.size ? ' (' + flat(i.size, 20) + ')' : '') +
      ' × ' + (Number(i.qty) || 1) +
      ' — ' + flat(i.sum, 40));
    (i.parts || []).slice(0, 10).forEach((x) => L.push('    – ' + flat(x, 80)));
  });

  L.push('');
  if (d.discount || d.shipping) L.push('Товари: ' + flat(d.subtotal || d.total, 40));
  if (d.discount) {
    L.push('Знижка' + (d.promoCode ? ' (' + flat(d.promoCode, 30) + ')' : '') +
      ': −' + flat(d.discount, 30));
  }
  if (d.shipping) L.push('Доставка: ' + flat(d.shipping, 30));
  L.push('💰 Разом: ' + flat(d.total, 40));
  if (d.gift && typeof d.gift === 'object') {
    L.push('🎁 Сертифікат ' + flat(d.gift.code, 20) + ': −' + flat(d.gift.off, 30) +
      (d.gift.left ? ' · лишилось ' + flat(d.gift.left, 30) : ''));
    L.push('💰 До сплати: ' + flat(d.gift.due, 30));
  }
  if (wait) L.push(wait);
  // сума не збігається з рахунком — менеджер має це побачити тут-таки
  if (d.note) L.push('⚠️ ' + flat(d.note, 200));

  if (d.comment) L.push('', quoted(d.comment));

  const text = L.join('\n');
  return text.length > TG_LIMIT ? clip(text, TG_LIMIT) + '\n…' : text;
}

async function tgSendOne(token, chatId, text, entities) {
  try {
    const res = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId, text: text, disable_web_page_preview: true,
        ...(entities && entities.length ? { entities } : {})
      })
    });
    const data = await res.json().catch(() => ({}));
    return { ok: !!data.ok, chatId: chatId, error: data.description || '' };
  } catch (e) {
    return { ok: false, chatId: chatId, error: 'немає звʼязку з Telegram' };
  }
}

/* entities — розмітка Telegram (код, що копіюється тапом). Довжини
   там рахують в UTF-16, тобто так само, як рядки JavaScript, тож
   indexOf і length годяться без перерахунку навіть після емодзі. */
async function tgSend(env, text, entities) {
  const ids = tgChats(env);
  if (!env.TG_TOKEN || !ids.length) {
    return {
      ok: false, sent: 0, total: 0,
      error: 'у воркері не задано ' + (!env.TG_TOKEN ? 'TG_TOKEN' : 'TG_CHAT') +
        ' (Settings → Variables and Secrets → Add → потім Deploy)'
    };
  }

  const results = await Promise.all(ids.map((id) => tgSendOne(env.TG_TOKEN, id, text, entities)));
  const failed = results.filter((r) => !r.ok);

  return {
    ok: failed.length < results.length, // хоч комусь дійшло
    sent: results.length - failed.length,
    total: results.length,
    error: failed.map((f) => f.chatId + ' — ' + f.error).join('; ')
  };
}

/* Хто писав боту — щоб адмін дізнався Chat ID для змінної TG_CHAT */
async function tgDetect(env) {
  if (!env.TG_TOKEN) {
    return { ok: false, error: 'у воркері не задано TG_TOKEN' };
  }
  try {
    const res = await fetch('https://api.telegram.org/bot' + env.TG_TOKEN + '/getUpdates');
    const data = await res.json().catch(() => ({}));
    if (!data.ok) return { ok: false, error: data.description || 'невірний токен бота' };

    const seen = {};
    (data.result || []).forEach((u) => {
      const msg = u.message || u.edited_message || u.my_chat_member;
      const chat = msg && msg.chat;
      if (!chat || !chat.id) return;
      seen[String(chat.id)] = {
        id: String(chat.id),
        name: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '',
        isGroup: chat.type === 'group' || chat.type === 'supergroup'
      };
    });

    const chats = Object.keys(seen).map((k) => seen[k]);
    if (!chats.length) {
      return {
        ok: false,
        error: 'повідомлень не знайдено. Напишіть боту будь-що (або додайте його в групу і напишіть там) і спробуйте ще раз'
      };
    }
    return { ok: true, chats: chats };
  } catch (e) {
    return { ok: false, error: 'немає звʼязку з Telegram' };
  }
}

/* ---------- Resend ---------- */

async function sendMail(env, to, subject, html, bcc, files) {
  if (!env.RESEND_KEY) {
    return {
      ok: false,
      error: 'у воркері не задано змінну RESEND_KEY (Settings → Variables and Secrets → Add → тип Secret → потім Deploy)'
    };
  }

  const payload = {
    from: env.MAIL_FROM || 'REYTER <onboarding@resend.dev>',
    to: [to],
    subject: subject,
    html: html
  };
  if (bcc) payload.bcc = [bcc];
  /* Вкладення — так Resend приймає готовий PDF: імʼя файла й
     його вміст у base64, рівно в такому вигляді, як його віддав
     банк. */
  if (Array.isArray(files) && files.length) payload.attachments = files;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + env.RESEND_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    return res.ok
      ? { ok: true, id: data.id }
      : { ok: false, error: data.message || 'Resend відповів кодом ' + res.status };
  } catch (e) {
    return { ok: false, error: 'немає звʼязку з Resend' };
  }
}

/* ---------- Відповідь ---------- */

function reply(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { ...cors, 'Content-Type': 'application/json' }
  });
}

/* ============================================================
   Оплата карткою: Monobank Еквайринг
   ------------------------------------------------------------
   Токен еквайрингу — це право виставляти рахунки й повертати
   гроші з рахунку магазину. У браузер він не потрапляє ніколи:
   сайт просить воркер, а токен лежить тут, поруч із рештою
   секретів (MONO_TOKEN).

   Головне правило: СУМУ РАХУНКУ РАХУЄ ВОРКЕР. Якби її передавав
   браузер, будь-хто міг би відкрити консоль і купити все за одну
   гривню. Тому воркер сам читає опублікований каталог, сам бере
   ціни, сам перевіряє промокод — а від сайту приймає лише перелік
   товарів і код.

   Стан оплати теж не зберігається ніде в нас: і адмінка, і
   сторінка подяки щоразу питають Monobank. Те, чого немає в
   нашій базі, неможливо ні підробити, ні розсинхронізувати.
   ============================================================ */

/* Лист із посиланням на оплату. Коротко й по суті: людина вже
   знає, що замовила, — їй потрібна кнопка й сума. */
function payHTML(d) {
  const en = d.lang === 'en';
  const T = en
    ? { hi: 'Hello', text: 'To complete your order, please pay by card:', pay: 'Pay', sum: 'Amount', note: 'The link is valid for 30 minutes. If it expires, ask us for a new one.' }
    : { hi: 'Вітаємо', text: 'Щоб завершити замовлення, оплатіть його карткою:', pay: 'Оплатити', sum: 'До сплати', note: 'Посилання дійсне 30 хвилин. Якщо не встигли — попросіть у нас нове.' };

  return `<!doctype html><html><body style="margin:0;background:#FCF8F0;font-family:Arial,Helvetica,sans-serif;color:#171B26">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
    <table width="100%" style="max-width:520px;background:#fff;border-radius:14px;overflow:hidden">
      <tr><td style="background:${BLUE};padding:22px;text-align:center">
        <img src="${LOGO}" alt="REYTER" width="150" style="display:block;margin:0 auto">
      </td></tr>
      <tr><td style="padding:24px">
        <p style="margin:0 0 10px;font-size:16px">${T.hi}, <b>${esc(clip(d.name, 60))}</b>!</p>
        <p style="margin:0 0 16px;color:#5b6270">${T.text}</p>
        <p style="margin:0 0 4px;color:#5b6270;font-size:13px">№ ${esc(clip(d.num, 40))}</p>
        <p style="margin:0 0 20px;font-size:20px"><b>${T.sum}: ${grouped(d.total)}&nbsp;${en ? 'UAH' : 'грн'}</b></p>
        <table cellpadding="0" cellspacing="0"><tr><td style="background:${BLUE};border-radius:999px">
          <a href="${esc(d.url)}" style="display:inline-block;padding:14px 34px;color:#fff;font-size:16px;font-weight:bold;text-decoration:none">${T.pay}</a>
        </td></tr></table>
        <p style="margin:18px 0 0;color:#8a8f99;font-size:12px">${T.note}</p>
      </td></tr>
      <tr><td style="background:${INK};padding:16px;text-align:center;color:#fff;font-size:12px">reyter.men</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

/* Лист із чеком. Сам чек — вкладенням; у тілі листа лише те,
   заради чого його відкривають: за що і на скільки. */
function receiptHTML(d) {
  const en = d.lang === 'en';
  const T = en
    ? { hi: 'Hello', text: 'Your receipt for the order is attached.', tax: 'Check it at the tax service', num: 'Order' }
    : { hi: 'Вітаємо', text: 'Чек за вашим замовленням — у вкладенні.', tax: 'Перевірити в податковій', num: 'Замовлення' };

  return `<!doctype html><html><body style="margin:0;background:#FCF8F0;font-family:Arial,Helvetica,sans-serif;color:#171B26">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
    <table width="100%" style="max-width:520px;background:#fff;border-radius:14px;overflow:hidden">
      <tr><td style="background:${BLUE};padding:22px;text-align:center">
        <img src="${LOGO}" alt="REYTER" width="150" style="display:block;margin:0 auto">
      </td></tr>
      <tr><td style="padding:24px">
        <p style="margin:0 0 10px;font-size:16px">${T.hi}${d.name ? ', <b>' + esc(clip(d.name, 60)) + '</b>' : ''}!</p>
        <p style="margin:0 0 14px;color:#5b6270">${T.text}</p>
        <p style="margin:0 0 16px;color:#5b6270;font-size:13px">${T.num} № ${esc(clip(d.num, 40))}</p>
        ${d.taxUrl ? '<p style="margin:0"><a href="' + esc(d.taxUrl) + '" style="color:' + BLUE + '">' + T.tax + ' →</a></p>' : ''}
      </td></tr>
      <tr><td style="background:${INK};padding:16px;text-align:center;color:#fff;font-size:12px">reyter.men</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

const MONO = 'https://api.monobank.ua/api/merchant';
const FB_PROJECT = 'reyter-18d2c';
const FB = `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents`;
const META_PIXEL = '1564358352080564';
const META_GRAPH = 'v25.0';
const META_CONTEXT_TTL = 7 * 24 * 60 * 60;

/* Firestore віддає значення в обгортках виду {stringValue: '…'}.
   Розгортаємо рівно так само, як це робить сайт. */
function fbValue(v) {
  if (v == null) return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fbValue);
  if ('mapValue' in v) return fbFields(v.mapValue.fields || {});
  return null;
}

function fbFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = fbValue(v);
  return out;
}

async function fbGet(path, idToken) {
  const res = await fetch(`${FB}/${path}`, {
    headers: idToken ? { Authorization: 'Bearer ' + idToken } : {}
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  return json && json.fields ? fbFields(json.fields) : null;
}

/* ============================================================
   Рівень програми лояльності
   ------------------------------------------------------------
   Воркер мусить порахувати ту саму суму, що показав кошик, —
   інакше покупець побачить у банку інше число, ніж хвилину тому
   на сайті. Але рівень не можна взяти з браузера: там його
   перепишуть за десять секунд.

   Тому браузер передає свій підписаний Google токен, а воркер
   читає ним документ учасника — ПРАВАМИ САМОГО ПОКУПЦЯ. Підробити
   тут нічого: токен підписує Google, а в документ учасника пише
   лише адмінка. Своїх прав у воркера немає й не треба.

   Пошту беремо з того ж токена, а не з полів запиту: інакше можна
   було б підставити чужу адресу й отримати чужий рівень.
   ============================================================ */

/** Пошта з тіла токена. Підпис НЕ перевіряємо — його перевірить
 *  сам Firestore, коли ми цим токеном щось попросимо. Тут потрібно
 *  лише знати, за яким ключем шукати документ. */
function emailFromToken(idToken) {
  try {
    const body = String(idToken || '').split('.')[1] || '';
    const json = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
    const data = JSON.parse(json);
    return String(data.email || '').trim().toLowerCase();
  } catch (e) {
    return '';
  }
}

/* Драбина рівнів. Справжню задає магазин в адмінці, і лежить вона
   в settings/public — там же, звідки її беруть сайт і правила
   бази. Одне джерело на трьох: інакше кошик показував би одну
   знижку, а банк просив іншу суму.

   Ці числа — запасний варіант на випадок, коли запису немає або
   він зіпсутий. Нуль тут був би гіршим за будь-яку драбину: він
   тихо забрав би знижку в усіх учасників одразу. */
const LOYALTY = [0, 0, 4, 8, 15];

function percentFrom(rules, level) {
  const rows = Array.isArray(rules && rules.levels) ? rules.levels : [];
  if (rows.length === 4 && level >= 1 && level <= 4) {
    const p = Number(rows[level - 1] && rows[level - 1].percent);
    if (Number.isFinite(p) && p >= 0 && p <= 90) return Math.round(p);
  }
  return LOYALTY[level] || 0;
}

const BASE_SILENT = 'Не вдалося перевірити вхід. Спробуйте за хвилину';
const SIGN_IN = 'Увійдіть у кабінет ще раз';
/** Хто це насправді. uid і пошту читаємо з тіла токена, а справжність
 *  доводить Firestore: документ users/{uid} він цим токеном покаже лише
 *  самому uid (404 — теж так: профілю може ще не бути). Рівень
 *  лояльності для цього не годиться — його правило пошти не звіряє.
 *  { uid, mail, verified } | { bad } — не він | { down } — база мовчить. */
async function whoIs(idToken) {
  const token = typeof idToken === 'string' ? idToken : '';
  if (token.length > 4000 || !/^[\w-]+\.[\w-]+\.[\w-]*$/.test(token)) return { bad: true };
  let data;
  try {
    const raw = atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
    data = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
  } catch (e) {
    return { bad: true };
  }
  const uid = data && typeof data.sub === 'string' ? data.sub : '';
  // uid іде в адресу: зі слешем чи «..» спитали б про інший документ
  if (!/^[\w-]{1,128}$/.test(uid)) return { bad: true };
  let status = 0;
  try {
    const res = await fetch(`${FB}/users/${uid}?mask.fieldPaths=uid`, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
    status = res.status;
    await res.body?.cancel();
  } catch (e) { /* мовчить */ }
  if (status === 401 || status === 403) return { bad: true };
  if (status !== 200 && status !== 404) return { down: true };
  const mail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  return { uid, mail, verified: data.email_verified === true && !!mail };
}

async function loyaltyLevel(idToken) {
  const mail = emailFromToken(idToken);
  if (!mail) return 0;
  const m = await fbGet('loyalty/' + encodeURIComponent(mail), idToken);
  return Math.max(0, Math.min(4, Math.round(Number(m && m.level) || 0)));
}

/** Каталог, який ЗАРАЗ бачить покупець: запланована публікація
 *  вмикається сама, щойно настає її час — так само, як на сайті.
 *
 *  Закриті товари лежать окремим документом, який без прав не
 *  прочитати. Тому їх питаємо ТОКЕНОМ ПОКУПЦЯ: якщо він у клубі —
 *  побачимо й порахуємо, якщо ні — просто не побачимо, і
 *  замовлення з таким товаром не оплатиться. Це не прикрість, а
 *  та сама стіна: хто не в клубі, той і купити не може. */
async function catalogueNow(idToken) {
  const [next, current, closed] = await Promise.all([
    fbGet('published/next'),
    fbGet('published/catalog'),
    idToken ? fbGet('published/friendly', idToken) : Promise.resolve(null)
  ]);
  const at = Number((next && next.publishAt) || 0);
  const due = !!next && at > 0 && at <= Date.now();
  const snap = due ? next : current;
  const open = Array.isArray(snap && snap.products) ? snap.products : [];
  const mine = Array.isArray(closed && closed.products) ? closed.products : [];
  return open.concat(mine);
}

/* Документ промокоду. Публічний код правила бази віддають усім,
   персональний (поле email) — лише власникові тієї пошти. Спершу
   питаємо БЕЗ токена: із простроченим база відмовила б і в
   публічному. Не віддала — пробуємо правами самого покупця. */
async function promoDoc(code, idToken) {
  const path = 'promos/' + encodeURIComponent(code);
  const open = await fbGet(path);
  return open || !idToken ? open : fbGet(path, idToken);
}

/* Усі категорії товару: він може стояти в кількох одразу, і код
   на будь-яку з них має спрацювати — як productCats() на сайті. */
function productCats(p) {
  const list = Array.isArray(p.categories) ? p.categories.filter(Boolean).map(String) : [];
  const main = String(p.category || '');
  if (main && !list.includes(main)) list.unshift(main);
  return list;
}

/* Знижка за промокодом — ті самі правила, що й на сайті. Код тут
   не для зручності, а для безпеки: якщо повірити знижці з
   браузера, у ній можна написати будь-що.

   Двійник promoCheck() з app/lib/promo.ts; що обидва дають одне
   число, стежить app/tools/promo-parity-check.ts.

   perUser тут немає навмисно: лічильник зростає вже після першого
   рахунку, і повторний рахунок за те саме замовлення втратив би
   знижку, яку покупець уже отримав. */
function promoOff(promo, lines, email, level) {
  if (!promo || promo.active === false) return 0;

  /* Рівень програми лояльності. Той самий розбір, що й на сайті:
     порожній перелік означає «усі рівні», інакше кожен код,
     створений до появи цього поля, перестав би діяти мовчки.

     Перевірка тут не дублює браузер, а замінює довіру до нього:
     рахунок у банку виставляє воркер, і саме його число стає
     грошима. Рівень він бере з бази токеном самого покупця —
     підробити його з консолі неможливо. */
  const levels = Array.isArray(promo.levels) ? promo.levels.map(Number).filter(Boolean) : [];
  const lvl = Math.max(0, Math.round(Number(level) || 0));
  if (lvl === 0 && promo.guests === false) return 0;
  if (levels.length && lvl > 0 && !levels.includes(lvl)) return 0;

  const now = Date.now();
  if (promo.email && String(promo.email).toLowerCase() !== String(email || '').toLowerCase()) return 0;
  if (promo.startsAt && now < Date.parse(promo.startsAt + 'T00:00:00')) return 0;
  if (promo.endsAt && now >= Date.parse(promo.endsAt + 'T23:59:59')) return 0;
  const limit = Number(promo.usageLimit) || 0;
  if (limit > 0 && (Number(promo.usedCount) || 0) >= limit) return 0;

  const goods = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const min = Number(promo.minTotal) || 0;
  if (min > 0 && goods < min) return 0;

  /* Адмінка пише products і categories. Поле list не писав ніхто
     з нинішнього коду — лишається запасним для дуже старих кодів. */
  const picked = (own) =>
    (Array.isArray(own) ? own : Array.isArray(promo.list) ? promo.list : []).map(String);
  const fits = (l) => {
    if (promo.excludeSale && l.sale) return false;
    if (promo.scope === 'products') return picked(promo.products).includes(l.id);
    if (promo.scope === 'categories') {
      const want = picked(promo.categories);
      return productCats(l).some((c) => want.includes(c));
    }
    return true;
  };
  const base = lines.filter(fits).reduce((s, l) => s + l.price * l.qty, 0);
  if (base <= 0) return 0;

  const value = Number(promo.value) || 0;
  const off = promo.type === 'fixed' ? Math.min(value, base) : Math.floor(base * value / 100);
  return Math.max(0, Math.min(Math.round(off), goods));
}

/** Перше фото товару — саме те, що покупець бачить на картці.
 *  Порожньо, якщо його немає або адреса не схожа на адресу. */
function firstImage(p) {
  const list = Array.isArray(p && p.images) ? p.images : [];
  const url = String(list[0] || '').trim();
  return /^https:\/\//.test(url) && url.length <= 500 ? url : '';
}

/** Рахунок за замовленням. Ціни — з каталогу, знижка — з коду,
 *  доставка — від сайту, але в межах здорового глузду.
 *
 *  agreed — знижка, вже записана в замовленні: з нею коду й рівня
 *  не перераховуємо. Лише для запитів із ключем адміністратора і
 *  лише коли сума товарів (subtotal) збігається з каталогом. */
async function priceOrder(d, idToken, agreed = null) {
  const products = await catalogueNow(idToken);
  const byId = new Map(products.map((p) => [String(p.id), p]));

  const lines = [];
  for (const raw of Array.isArray(d.items) ? d.items.slice(0, 50) : []) {
    const p = byId.get(String(raw.id || ''));
    if (!p) continue;
    const qty = Math.max(1, Math.min(50, Math.round(Number(raw.qty) || 1)));
    lines.push({
      id: String(p.id),
      name: String(p.name || p.id),
      category: String(p.category || ''),
      categories: productCats(p),
      size: clip(raw.size, 12),
      price: Math.max(0, Math.round(Number(p.price) || 0)),
      sale: !!p.sale,
      qty: qty,
      /* Фото для сторінки оплати. Банк показує кошик, і без
         картинок там сірі заглушки — людина бачить рахунок на
         тисячу гривень і чотири порожні квадрати. */
      icon: firstImage(p)
    });
  }
  if (!lines.length) return { error: 'У замовленні немає жодного товару з каталогу' };

  const goods = lines.reduce((s, l) => s + l.price * l.qty, 0);

  /* Замовлення пише браузер покупця, а правила бази звіряють знижку
     лише з ЙОГО Ж сумою товарів: ціни ×10 і «знижка» на весь кошик
     дали б рахунок на 1 грн. Тому беремо записане, тільки коли
     товари там коштують стільки ж, скільки в каталозі. */
  if (agreed !== null && d.subtotal !== goods) agreed = null;

  let off = agreed === null ? 0 : agreed;
  const code = String(d.promo || '').trim().toUpperCase().replace(/\s+/g, '');
  if (code && agreed === null) {
    const promo = await promoDoc(code, idToken);
    /* Рівень потрібен і промокоду: код може діяти не на всіх.
       Читаємо його раз і передаємо далі — нижче він знадобиться
       ще й для власної знижки за рівнем. */
    const lvl = idToken ? await loyaltyLevel(idToken) : 0;
    /* Персональний код сайт звіряє з поштою АКАУНТА — тож і тут
       вона перша, а пошта із запиту лишається для гостя. */
    off = promoOff(promo, lines, emailFromToken(idToken) || d.to || d.email || '', lvl);
  }

  /* Доставку рахує перевізник на сайті, і підробити її в бік
     зменшення означає лише недоплатити за пересилку — товар усе
     одно оплачується повністю. Але межу ставимо: рахунок на
     мільйон за «доставку» нікому не потрібен. */
  const shipping = Math.max(0, Math.min(5000, Math.round(Number(d.shipping) || 0)));

  /* Знижка за рівнем. Правила винятків і стеля лежать у
     settings/public — там же, звідки їх бере сайт, тож обидва
     рахують однаково. */
  let loyalty = 0;
  if (agreed === null && d.loyalty !== false && idToken) {
    const level = await loyaltyLevel(idToken);
    const box = (await fbGet('settings/public')) || {};
    const rules = (box.loyalty && typeof box.loyalty === 'object') ? box.loyalty : {};
    const percent = percentFrom(rules, level);
    if (percent > 0) {
      const skipSale = rules.skipSale === true;
      const skipCats = Array.isArray(rules.skipCats) ? rules.skipCats.map(String) : [];
      const cap = Math.max(0, Math.round(Number(rules.cap) || 0));

      const base = lines
        .filter((l) => !(skipSale && l.sale) && !skipCats.includes(String(l.category || '')))
        .reduce((s, l) => s + l.price * l.qty, 0);
      loyalty = Math.round((base * percent) / 100);

      /* Стеля зрізає саме лояльність: промокод — обіцянка,
         названа числом, яку покупець уже прочитав. */
      if (cap > 0) {
        const ceiling = Math.floor((goods * cap) / 100);
        if (off + loyalty > ceiling) loyalty = Math.max(0, ceiling - off);
      }
    }
  }

  const discount = Math.min(goods, off + loyalty);
  return { lines, goods, discount, promoOff: off, loyalty, shipping, total: Math.max(1, goods - discount + shipping) };
}

/* Виписка банку. Вікно не довше за 31 день — це межа самого
   Monobank, і за неї він відповідає помилкою замість даних.
   Тому питаємо місяцями й склеюємо.

   silent — банк не відповів зовсім. Це не «оплат немає»: хто виставляє
   рахунок, мусить на цьому спинитись. */
async function monoStatement(env, days = 30, ms) {
  const now = Math.floor(Date.now() / 1000);
  const window = 30 * 24 * 3600;
  const out = [];
  for (let back = 0; back < days * 24 * 3600; back += window) {
    const to = now - back;
    const from = Math.max(now - days * 24 * 3600, to - window);
    const r = await monoCall(env, '/statement?from=' + from + '&to=' + to, { method: 'GET' }, ms);
    if (!r.ok) return { ok: false, silent: !r.status, error: (r.data && r.data.errText) || 'Виписка недоступна', list: out };
    out.push(...((r.data && r.data.list) || []));
    if (from <= now - days * 24 * 3600) break;
  }
  return { ok: true, error: '', list: out };
}

/** Запит до банку. Не кидає: обрив чи мовчанка — це status 0. Межу
 *  часу має лише ЧИТАННЯ: завислий банк тримав би й нас, і того, хто
 *  чекає. А повернення чи рахунок, кинуті посередині, банк однаково
 *  виконає — людина повторить, і гроші підуть двічі. */
async function monoCall(env, path, init, ms = 10_000) {
  const reads = path.startsWith('/invoice/status') || path.startsWith('/statement');
  try {
    const res = await fetch(MONO + path, {
      ...init,
      headers: { 'X-Token': env.MONO_TOKEN, 'Content-Type': 'application/json', ...(init && init.headers) },
      ...(reads ? { signal: AbortSignal.timeout(ms) } : {})
    });
    const data = await res.json().catch((e) => {
      /* Обірвалось посеред відповіді — теж мовчанка. Інакше половина
         виписки стала б порожньою, тобто «за цим не платили». */
      if (reads && !(e instanceof SyntaxError)) throw e;
      return {};
    });
    return { ok: res.ok, status: res.status, data: data || {} };
  } catch (e) {
    return { ok: false, status: 0, data: { errText: 'Monobank не відповів' } };
  }
}

/* ============================================================
   Meta Conversions API: Purchase
   ------------------------------------------------------------
   Браузерний Pixel і сервер надсилають один event_id, тому Meta
   бачить одну покупку, а не дві. Серверна подія народжується не
   зі сторінки «дякуємо», а з підписаного webhook Monobank — її
   не можна підробити з консолі й вона не губиться через блокер.

   При створенні рахунку кладемо у KV лише потрібний мінімум:
   хеші пошти/телефону, _fbp/_fbc, технічні дані запиту та склад
   кошика. Сирі контакти в KV не потрапляють. Через сім днів
   запис видаляється сам — довше Meta стару подію не прийме.
   ============================================================ */

function metaKey(invoiceId) {
  return 'purchase:' + clip(invoiceId, 60);
}

function normalizeMetaEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return EMAIL_RE.test(email) ? email : '';
}

function normalizeMetaPhone(value) {
  let phone = String(value || '').replace(/\D/g, '');
  // Український локальний запис 0XX… → міжнародний 380XX…
  if (phone.length === 10 && phone.startsWith('0')) phone = '38' + phone;
  return phone.length >= 8 && phone.length <= 15 ? phone : '';
}

async function sha256(value) {
  if (!value) return '';
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function metaCookie(value) {
  const cookie = clip(value, 250).trim();
  return /^fb\.\d+\.\d+\.[A-Za-z0-9._-]+$/.test(cookie) ? cookie : '';
}

function metaEventId(orderNum) {
  return 'reyter_purchase_' + clip(orderNum, 40).trim();
}

async function rememberMetaPurchase(env, request, d, bill, invoiceId, type) {
  if (!env.CAPI_PENDING || !invoiceId) return false;

  const orderNum = clip(d.orderNum || d.num, 40).trim();
  if (!orderNum) return false;

  const [emailHash, phoneHash] = await Promise.all([
    sha256(normalizeMetaEmail(d.to || d.email)),
    sha256(normalizeMetaPhone(d.phone))
  ]);
  const meta = d.meta && typeof d.meta === 'object' ? d.meta : {};
  const fromBuyer = type === 'pay-create';
  const fbp = metaCookie(meta.fbp);
  const fbc = metaCookie(meta.fbc);
  const context = {
    version: 1,
    orderNum,
    eventId: metaEventId(orderNum),
    createdAt: new Date().toISOString(),
    userData: {
      ...(emailHash ? { em: [emailHash] } : {}),
      ...(phoneHash ? { ph: [phoneHash] } : {}),
      ...(fbp ? { fbp } : {}),
      ...(fbc ? { fbc } : {}),
      /* Для рахунку, який створив менеджер, це були б IP та
         браузер менеджера, а не покупця — такі дані гірші за
         відсутні, тому беремо їх лише з кошика покупця. */
      ...(fromBuyer && request.headers.get('CF-Connecting-IP')
        ? { client_ip_address: clip(request.headers.get('CF-Connecting-IP'), 64) }
        : {}),
      ...(fromBuyer && request.headers.get('User-Agent')
        ? { client_user_agent: clip(request.headers.get('User-Agent'), 500) }
        : {})
    },
    contentIds: (bill.lines || []).slice(0, 50).map((line) => String(line.id)),
    contents: (bill.lines || []).slice(0, 50).map((line) => ({
      id: String(line.id),
      quantity: Number(line.qty) || 1,
      item_price: Number(line.price) || 0
    })),
    numItems: (bill.lines || []).reduce((sum, line) => sum + (Number(line.qty) || 1), 0)
  };

  await env.CAPI_PENDING.put(metaKey(invoiceId), JSON.stringify(context), {
    expirationTtl: META_CONTEXT_TTL
  });
  return true;
}

function metaEventTime(payment) {
  const raw = Date.parse(payment.modifiedDate || payment.createdDate || '');
  const now = Date.now();
  // Meta приймає серверні події лише в межах останніх семи днів.
  const at = Number.isFinite(raw) && raw <= now + 5 * 60_000 && now - raw < META_CONTEXT_TTL * 1000
    ? raw
    : now;
  return Math.floor(at / 1000);
}

async function sendMetaPurchase(env, payment) {
  if (!env.CAPI_PENDING) return { ok: false, skipped: 'kv_missing' };
  if (!env.META_CAPI_TOKEN) return { ok: false, skipped: 'token_missing' };

  const invoiceId = clip(payment.invoiceId, 60);
  if (!invoiceId) return { ok: false, skipped: 'invoice_missing' };
  const context = await env.CAPI_PENDING.get(metaKey(invoiceId), 'json');
  if (!context) return { ok: false, skipped: 'context_missing' };
  if (context.sentAt) return { ok: true, skipped: 'already_sent' };

  const userData = context.userData && typeof context.userData === 'object' ? context.userData : {};
  if (!Object.keys(userData).length) return { ok: false, skipped: 'user_data_missing' };

  const amount = Math.max(0, Math.round(Number(payment.amount) || 0) / 100);
  if (!amount) return { ok: false, skipped: 'amount_missing' };

  const payload = {
    data: [{
      event_name: 'Purchase',
      event_time: metaEventTime(payment),
      event_id: context.eventId,
      action_source: 'website',
      event_source_url: 'https://reyter.men/thanks?num=' + encodeURIComponent(context.orderNum),
      user_data: userData,
      custom_data: {
        currency: 'UAH',
        value: amount,
        order_id: context.orderNum,
        content_type: 'product',
        content_ids: context.contentIds || [],
        contents: context.contents || [],
        num_items: Number(context.numItems) || 0
      }
    }],
    ...(env.META_TEST_EVENT_CODE ? { test_event_code: env.META_TEST_EVENT_CODE } : {})
  };

  const pixel = clip(env.META_PIXEL_ID || META_PIXEL, 30).replace(/\D/g, '');
  const res = await fetch(`https://graph.facebook.com/${META_GRAPH}/${pixel}/events`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + env.META_CAPI_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || Number(result.events_received) < 1) {
    const error = result && result.error ? result.error : {};
    console.error('meta_capi_failed', {
      status: res.status,
      code: error.code || 0,
      subcode: error.error_subcode || 0,
      message: clip(error.message || 'Meta не прийняла подію', 180)
    });
    return { ok: false, skipped: '', status: res.status };
  }

  await env.CAPI_PENDING.put(metaKey(invoiceId), JSON.stringify({
    ...context,
    sentAt: new Date().toISOString()
  }), { expirationTtl: META_CONTEXT_TTL });
  console.log('meta_capi_purchase_sent', { eventId: context.eventId, eventsReceived: result.events_received });
  return { ok: true, skipped: '' };
}

/** Рахунок у Monobank. Сума — тільки та, що порахував воркер.
 *
 *  Банк ЗВІРЯЄ кошик із сумою: сума всіх рядків мінус знижки має
 *  дорівнювати amount копійка в копійку, інакше рахунок не
 *  створюється взагалі. Доти кошик містив лише товари — і кожне
 *  замовлення з доставкою всередині суми або зі знижкою банк
 *  відкидав. Міжнародні падали всі до одного: там доставка в
 *  сумі завжди. NP-замовлення з оплатою у відділенні проходили,
 *  бо там доставка нульова, — тому поломка й ховалась так довго.
 *
 *  Тому доставка тепер їде окремим рядком кошика, а знижка —
 *  полем discounts (VALUE, у копійках), розкиданим по товарних
 *  рядках пропорційно. Хвіст від округлення лягає в перший рядок:
 *  рівність із amount має бути точною, а не приблизною. */
async function monoInvoice(env, { total, lines, num, lang, hook, discount, shipping, gift }) {
  /* Магазин переїхав у корінь домену 14.08.2026. Рахунки,
     виставлені до переїзду, несуть у собі стару адресу
     /new/thanks — вона жива й веде куди слід переадресацією. */
  const site = 'https://reyter.men';

  const goodsKop = (lines || []).reduce((n, l) => n + Math.round(l.price * 100) * l.qty, 0);
  const shipKop = Math.max(0, Math.round(Number(shipping) || 0) * 100);
  const amountKop = Math.round(total * 100);
  /* Скільки знижки треба показати в кошику, щоб рівність зійшлась.
     Рахуємо від фактичних чисел, а не від поля discount: після
     округлень саме ця різниця і є істиною. */
  let offKop = Math.max(0, goodsKop + shipKop - amountKop);

  let basket = (lines || []).slice(0, 50).map((l) => {
    const row = {
      name: clip(l.name + (l.size ? ' · ' + l.size : ''), 100),
      qty: l.qty,
      sum: Math.round(l.price * 100),
      unit: 'шт',
      code: clip(l.id, 40)
    };
    // порожнього поля не кладемо: банк уміє не зрозуміти й таке
    if (l.icon) row.icon = l.icon;
    return row;
  });

  if (offKop > 0 && goodsKop > 0) {
    let left = offKop;
    basket.forEach((row, i) => {
      const rowKop = row.sum * row.qty;
      const share = i === basket.length - 1 ? left : Math.min(left, Math.round((offKop * rowKop) / goodsKop));
      if (share > 0) {
        row.discounts = [{ type: 'DISCOUNT', mode: 'VALUE', value: Math.min(share, rowKop) }];
        left -= Math.min(share, rowKop);
      }
    });
    /* Не розклалося без залишку — досипаємо туди, де ще є місце,
       починаючи з першого рядка. Коли сертифікат закриває майже
       все, самого першого може не вистачити, а розбіжність навіть
       на копійку — це відмова банку. */
    for (const row of basket) {
      if (left <= 0) break;
      const have = (row.discounts && row.discounts[0] && row.discounts[0].value) || 0;
      const more = Math.min(left, row.sum * row.qty - have);
      if (more <= 0) continue;
      row.discounts = [{ type: 'DISCOUNT', mode: 'VALUE', value: have + more }];
      left -= more;
    }
    /* Рядки, які сертифікат закрив повністю, банку не показуємо:
       платити за них нічого. Закрив усі — лишиться сама доставка. */
    if (gift) {
      basket = basket.filter((row) => !row.discounts || row.discounts[0].value < row.sum * row.qty);
    }
  }

  if (shipKop > 0) {
    basket.push({
      name: lang === 'en' ? 'Shipping' : 'Доставка',
      qty: 1,
      sum: shipKop,
      unit: 'шт',
      code: 'SHIPPING'
    });
  }

  const body = {
    // Monobank рахує в копійках
    amount: amountKop,
    ccy: 980,
    merchantPaymInfo: {
      reference: clip(num, 40),
      destination: (lang === 'en' ? 'Order No. ' : 'Замовлення №') + clip(num, 40) + ' — REYTER',
      basketOrder: basket
    },
    redirectUrl: `${site}${lang === 'en' ? '/en' : ''}/thanks?num=${encodeURIComponent(clip(num, 40))}`,
    /* Куди банк сам повідомить про оплату. Адреса — цей же
       воркер, шлях /mono; підпис перевіряється там-таки. */
    webHookUrl: hook || undefined,
    /* Півгодини на оплату. Менше — і людина не встигне дійти до
       картки; більше — і рахунок висить, коли товар уже продано. */
    validity: 1800,
    paymentType: 'debit'
  };
  let r = await monoCall(env, '/invoice/create', { method: 'POST', body: JSON.stringify(body) });

  /* Якщо банк не прийняв рахунок, а в кошику були фото — пробуємо
     ще раз без них.

     Фото тут прикраса: без них сторінка оплати виглядає гірше, з
     ними — краще, але жодне з цього не варте незробленої оплати.
     Банк уже одного разу відкидав кошик мовчки (за доставку в
     сумі), і ціна тієї помилки — жодне міжнародне замовлення не
     оплачувалось місяцями. Другого такого разу не буде. */
  if ((!r.ok || !r.data.invoiceId) && basket.some((x) => x.icon)) {
    body.merchantPaymInfo.basketOrder = basket.map((x) => {
      const copy = Object.assign({}, x);
      delete copy.icon;
      return copy;
    });
    r = await monoCall(env, '/invoice/create', { method: 'POST', body: JSON.stringify(body) });
  }

  if (!r.ok || !r.data.invoiceId) {
    return { ok: false, error: r.data.errText || r.data.errorDescription || 'Monobank не створив рахунок' };
  }
  return { ok: true, invoiceId: r.data.invoiceId, pageUrl: r.data.pageUrl };
}

/* ============================================================
   Скільки разів поспіль можна просити рахунок
   ------------------------------------------------------------
   Створення рахунку відкрите для сайту — інакше покупець не зміг
   би оплатити. Але відкритий шлях без ліку означає, що його можна
   смикати ботом: грошей це не коштує, зате кабінет засипає
   порожніми рахунками, а банк рано чи пізно почне відмовляти всім.

   Лічильник у памʼяті воркера, не в сховищі: він живе стільки,
   скільки живе ізолят, і при великому напливі частину запитів
   пропустить. Це свідомий розмін — за точний лік довелося б
   платити зверненням у сховище на КОЖЕН запит. Проти простого
   циклу цього досить, а проти справжньої атаки однаково потрібен
   не лічильник, а Cloudflare перед воркером.
   ============================================================ */

const SEEN = new Map();
/** Купівлі сертифікатів рахуємо окремо: просити їх безплатно, і
 *  замкнути цим звичайні оплати не можна. */
const SEEN_BUYS = new Map();
/** Скільки рахунків на одне замовлення за десять хвилин. */
const PER_ORDER = 5;
/** І скільки на весь магазин за хвилину. */
const PER_MINUTE = 60;
/** З них одній адресі: одна людина не має зачинити касу всім. */
const PER_PLACE = 40;

/** Лічимо ВИСТАВЛЕНІ рахунки, а не запити: порожній кошик чи збій
 *  банку нічого не коштують, і карати за них чеканням нема за що.
 *  Але місце займаємо до роботи, інакше два запити водночас пройшли б
 *  межу обидва. Рахунок є — bill(), не вийшло — free(); забуте місце
 *  за хвилину звільняється само. */
function tooOften(ref, from, seen = SEEN) {
  const now = Date.now();
  // прибираємо старе, щоб мапа не росла нескінченно
  for (const [k, list] of seen) {
    const live = list.filter((x) => now - x.at < (x.billed ? 600_000 : 60_000));
    if (live.length) seen.set(k, live);
    else seen.delete(k);
  }

  const all = [...seen.values()].flat().filter((x) => now - x.at < 60_000);
  if (all.length >= PER_MINUTE || all.filter((x) => x.from === from).length >= PER_PLACE) {
    return { error: 'Забагато запитів на оплату. Спробуйте за хвилину.' };
  }

  const key = String(ref || 'без-номера');
  const mine = seen.get(key) || [];
  if (mine.length >= PER_ORDER) {
    return {
      error: mine.filter((x) => x.billed).length > 1
        ? 'Для цього замовлення вже виставляли кілька рахунків. Зачекайте десять хвилин або напишіть нам.'
        : 'Попередні запити на оплату ще виконуються. Спробуйте за хвилину.'
    };
  }
  const slot = { at: now, from, billed: false };
  seen.set(key, [...mine, slot]);
  return {
    error: '',
    bill: () => { slot.billed = true; },
    free: () => {
      if (!slot.billed) seen.set(key, (seen.get(key) || []).filter((x) => x !== slot));
    }
  };
}

/* ============================================================
   Вебхук Monobank
   ------------------------------------------------------------
   Банк сам сповіщає про оплату — і це єдиний спосіб дізнатись про
   неї тоді, коли адмінка закрита. Але вірити такому повідомленню
   на слово не можна: адресу вебхука видно в кожному рахунку, і
   надіслати на неї «оплачено» може будь-хто.

   Тому підпис перевіряється завжди: банк підписує тіло запиту
   своїм ключем (ECDSA P-256 + SHA-256), а відкритий ключ віддає
   окремим методом. Не збігся — мовчки відмовляємо.

   Підпис доводить лише те, що лист від БАНКУ. Чи рахунок наш, він
   не каже: ключ у банку, схоже, один на всіх, тож будь-хто з
   безкоштовним тестовим токеном міг би виставити рахунок із
   номером нашого замовлення й адресою нашого вебхука. Тому про
   кожні гроші перепитуємо банк своїм токеном (moneyNews).

   Що робить вебхук: пише в Telegram, що гроші прийшли. Статус
   замовлення він НЕ міняє навмисно — підтвердження списує товар
   зі складу, а це найтонша логіка в усьому магазині, і жити вона
   має в одному місці, а не в двох. Менеджер відкриє адмінку й
   побачить, що замовлення вже оплачене.
   ============================================================ */

let PUBKEY = null;
/* Коли востаннє перечитували ключ через підпис, що не зійшовся. */
let PUBKEY_RETRY_AT = 0;
const PUBKEY_RETRY_MS = 60_000;

async function monoPubKey(env, fresh) {
  if (PUBKEY && !fresh) return PUBKEY;
  const r = await monoCall(env, '/pubkey', { method: 'GET' });
  const raw = r.data && r.data.key;
  if (!raw) return null;

  // ключ приходить як PEM у base64 — розгортаємо до самих байтів
  const pem = atob(raw).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  PUBKEY = await crypto.subtle.importKey(
    'spki', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
  );
  return PUBKEY;
}

/* Банк підписує у форматі ASN.1 DER: 30 len 02 len r 02 len s, а
   WebCrypto розуміє лише сирі r і s, по 32 байти кожне. Без цього
   перетворення КОЖЕН справжній вебхук діставав 403.

   Числа в DER змінної довжини: спереду буває нуль (коли старший
   біт одиниця), а малі числа коротші за 32 байти. Довжини звіряємо
   суворо; усе, що не сходиться, — null, тобто «не підпис». */
function rawSignature(sig) {
  if (sig.length === 64) return sig;
  if (sig.length < 8 || sig[0] !== 0x30 || sig[1] !== sig.length - 2) return null;

  const out = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const len = sig[at + 1];
    const from = at + 2;
    if (sig[at] !== 0x02 || !(len >= 1 && len <= 33) || from + len > sig.length) return null;
    if (sig[from] & 0x80) return null; // відʼємне число
    if (len > 1 && sig[from] === 0 && !(sig[from + 1] & 0x80)) return null; // зайвий нуль
    const num = sig.subarray(sig[from] === 0 ? from + 1 : from, from + len);
    if (num.length > 32) return null;
    out.set(num, end - num.length);
    at = from + len;
  }
  return at === sig.length ? out : null;
}

async function signedByMono(env, body, sign) {
  if (!sign) return false;
  try {
    const sig = rawSignature(Uint8Array.from(atob(sign), (c) => c.charCodeAt(0)));
    if (!sig) return false;
    const data = new TextEncoder().encode(body);
    const fits = (key) => crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, data);

    const cached = !!PUBKEY;
    const key = await monoPubKey(env);
    if (!key) return false;
    if (await fits(key)) return true;

    /* Не зійшлось — можливо, банк змінив ключ, а в нас старий.
       Перечитуємо раз, і не частіше ніж раз на хвилину: інакше
       чужими підписами можна було б засипати банк запитами. Ключ,
       щойно взятий у банку, перечитувати немає чого. */
    const now = Date.now();
    if (!cached || now - PUBKEY_RETRY_AT < PUBKEY_RETRY_MS) return false;
    PUBKEY_RETRY_AT = now;
    const next = await monoPubKey(env, true);
    return !!next && await fits(next);
  } catch (e) {
    return false;
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Рахунок очима банку, нашим токеном. Повертає сам рахунок,
 *  'foreign' — такого рахунку в нас немає, або null — банк так і
 *  не відповів.
 *  fits — чи вже те, на що чекаємо: банк буває, відстає від
 *  власного листа. Не дочекались — віддаємо, що є. */
async function ownInvoice(env, invoiceId, { pauses = [0, 500, 1500], ms = 4000, fits } = {}) {
  let last = null;
  for (const pause of pauses) {
    if (pause) await sleep(pause);
    const r = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(invoiceId), { method: 'GET' }, ms);
    if (r.status === 400 || r.status === 404) return 'foreign';
    if (r.ok && r.data.status) {
      last = r.data;
      if (!fits || fits(last)) return last;
    }
  }
  return last;
}

/* Скільки за рахунком повернули, у копійках. Банк лишає в переліку
   й невдалі спроби, і ті, що ще обробляє, — грошей вони не рухали.
   У виписці запис буває без стану: такий завершений. finalAmount є
   не всюди, і питаємо його, лише коли переліку немає. */
const refundsOf = (inv, ...states) => (Array.isArray(inv.cancelList) ? inv.cancelList : [])
  .filter((c) => c && states.includes(c.status || 'success'));
const kopOf = (list) => list.reduce((n, c) => n + (Number(c.amount) || 0), 0);

function refundedKop(inv) {
  const amount = Number(inv.amount) || 0;
  const final = Number(inv.finalAmount) || 0;
  const done = kopOf(refundsOf(inv, 'success'));
  const none = !refundsOf(inv, 'success', 'processing', 'failure').length;
  const gone = done || (inv.status === 'reversed' || (none && final) ? amount - final : 0);
  return Math.max(0, Math.min(amount, gone));
}

/** Скільки повернуто за словами листа. Без cancelList і finalAmount
 *  він про суму не каже нічого, і брати з нього нема чого. */
const saidKop = (w) => (w.cancelList || w.finalAmount != null ? refundedKop(w) : 0);

/** Рахунок очима банку → рядок для реєстру, копійки. */
function payOf(inv) {
  const paid = inv.status === 'success' || inv.status === 'reversed' ? Number(inv.amount) || 0 : 0;
  return {
    invoice: clip(inv.invoiceId, 60),
    paid,
    back: Math.min(paid, refundedKop(inv)),
    wait: kopOf(refundsOf(inv, 'processing')),
    refused: refundsOf(inv, 'failure').length
  };
}

/* Про що вже написали. KV памʼятає між ізолятами, але щойно
   записане бачить не одразу — тож поруч лежить памʼять самого
   ізолята: повтор банку найчастіше приходить за секунду. */
const TOLD = new Set();
const TOLD_TTL = 7 * 24 * 60 * 60;

/* Банк уже дістав 200 і вдруге не напише: якби здались одразу,
   новина про гроші зникла б через секундний збій Telegram. */
async function tgSure(env, text, entities) {
  /* Telegram буває й не відмовляє, а мовчить: без межі часу до
     другої спроби не дійшло б ніколи. */
  const send = () => Promise.race([
    tgSend(env, text, entities),
    sleep(5000).then(() => ({ ok: false, error: 'Telegram мовчить' }))
  ]);
  const sent = await send();
  if (sent.ok) return sent;
  await sleep(2000);
  return send();
}

/** true — про це вже знають: сказали щойно або раніше. */
async function tellOnce(env, key, text) {
  if (TOLD.has(key)) return true;
  if (TOLD.size > 500) TOLD.clear();
  TOLD.add(key);

  /* Сховища немає або воно впало — пишемо: краще двічі, ніж
     жодного разу. */
  const seen = env.CAPI_PENDING ? await env.CAPI_PENDING.get(key).catch(() => null) : null;
  if (seen) return true;

  const sent = await tgSure(env, text);
  if (!sent.ok) {
    TOLD.delete(key);
    console.error('mono_webhook_telegram_failed', { message: clip(sent.error, 180) });
    return false;
  }
  if (env.CAPI_PENDING) {
    await env.CAPI_PENDING.put(key, '1', { expirationTtl: TOLD_TTL }).catch(() => {});
  }
  return true;
}

/** «200 грн із 1 000, лишилось 800 грн», копійки. */
const backText = (back, amount) => uah(back / 100) +
  (back < amount ? ' із ' + grouped(amount / 100) + ', лишилось ' + uah((amount - back) / 100) : '');

/** Новина про гроші: звірити з банком, записати в реєстр, якщо там
 *  є такий номер, і сказати магазинові; оплату — ще й у Meta.
 *
 *  credit — звірка, якої вебхук чекає перед «ok». Для звичайного
 *  замовлення її немає: усе тут, без поспіху. */
async function moneyNews(env, ctx, w, credit) {
  const first = await credit;
  const id = clip(w.invoiceId, 60);
  const ref = String(w.reference || '');
  const buy = isGiftNum(ref);
  let { gift, bank } = first || await giftCredit(env, ctx, w, { ledger: { ms: 1500 } });
  /* Купівлю сертифіката банк принесе ще раз — йому сказали «ні».
     Решту — ні, тож допитуємось самі. */
  if (!buy && first && (gift.unsure || (gift.down && !gift.absent))) {
    ({ gift, bank } = await giftCredit(env, ctx, w, { pauses: [500, 1500, 3000], ledger: { tries: 2 } }));
  }
  if (bank === 'foreign') {
    /* Виставляючи рахунок, ми лишаємо про нього запис у KV. Є запис —
       рахунок наш, хай банк на мить його й «не знайшов»: пишемо як
       незвірене, бо вдруге банк про ці гроші не нагадає. */
    const ours = env.CAPI_PENDING ? await env.CAPI_PENDING.get(metaKey(id)).catch(() => null) : null;
    console.warn('mono_webhook_foreign_invoice', { status: w.status, invoiceId: id, ours: !!ours });
    if (!ours) return;
    bank = null;
    gift = { ...gift, unsure: true };
  }
  if (!buy && gift.unsure) {
    const book = await giftLedger(env, ctx, 'order', { orderNum: ref }, { ms: 1500 });
    gift = book.kind ? { ...book, unsure: true } : book;
  }

  const jobs = [];
  /* Про гроші, які реєстр записав, каже він сам (giftSay): новина
     лежить там, доки не дійде. Тут — лише те, чого він не знає. */
  const settled = (!!gift.kind || (!!gift.late && w.status === 'success')) && !gift.down && !gift.unsure &&
    (w.status !== 'reversed' || (!!bank && refundedKop(bank) >= saidKop(w)));

  /* Лист про оплату міг запізнитись, і гроші вже повернули. Про
     повернення банк пише окремо — «ОПЛАЧЕНО» тут збрехало б. */
  const gone = w.status === 'success' && !!bank &&
    (bank.status === 'reversed' || (bank.cancelList || []).length > 0) &&
    refundedKop(bank) >= (Number(bank.amount) || 0);

  /* Банк ще відстає від власного листа — віримо листу: рахунок
     наш, і лист підписаний. Це лише слова: до реєстру сума з
     листа не потрапляє ніколи. */
  const inv = bank && bank.status === w.status ? { ...w, ...bank } : w;
  /* За купівлю сертифіката «наш рахунок» — ще не «оплачено»: код
     зʼявиться, коли банк підтвердить, а досі це не звірено. */
  const sure = !!bank && !(buy && gift.unsure);
  const waits = buy && (gift.unsure || gift.down);
  const hrn = (kop) => uah((Number(kop) || 0) / 100);
  /* Незвірене мусить бути видно з ПЕРШОГО рядка: на телефоні
     читають лише його. А «банк мовчить» можна й підлаштувати —
     загнати нас зайвими запитами в 429 і підсунути чужий лист. */
  const title = (good, plain) => (sure ? good : '⚠️ НЕ ЗВІРЕНО З БАНКОМ: ' + plain) + ' ';
  const tail =
    '\nЗамовлення №' + clip(String(inv.reference || ''), 40) +
    '\nРахунок ' + id +
    (sure ? '' : '\nПеревірте в адмінці, перш ніж відправляти') +
    giftWarning(String(inv.reference || ''), gift, w.status);
  /* Банк повторить лист, і тоді новина буде вже справжня: під тим
     самим ключем вона б не пройшла. */
  const key = (what) => 'told:' + id + ':' + what + (waits ? ':wait' : '');

  if (w.status === 'success') {
    if (!gone) {
      if (!settled) {
        jobs.push(tellOnce(env, key('success'), title('💳 ОПЛАЧЕНО', 'оплата') + hrn(inv.amount) + tail));
      }
      if (sure || !buy) jobs.push(sendMetaPurchase(env, inv));
    }
  } else if (!settled) {
    const amount = Number(inv.amount) || 0;
    // банк ще не знає про друге повернення — тоді більша сума в листі
    const back = Math.max(refundedKop(inv), saidKop(w));
    jobs.push(tellOnce(
      env,
      // часткових повернень буває кілька, і про кожне треба знати
      key('reversed:' + back),
      title('↩️ ПОВЕРНЕНО', 'повернення') + backText(back, amount) + tail
    ));
  }
  const bad = (await Promise.allSettled(jobs)).find((x) => x.status === 'rejected');
  if (bad) throw bad.reason;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ============================================================
   МАРКЕТИНГОВІ РОЗСИЛКИ
   ------------------------------------------------------------
   Це ІНША система Resend, ніж листи про замовлення, і плутати
   їх не можна. Транзакційні листи обмежені сотнею на добу й
   трьома тисячами на місяць. Розсилки не рахуються в цю межу
   зовсім: там обмежена не кількість листів, а кількість людей у
   базі — тисяча на безкоштовному тарифі. Тобто написати тим
   самим девʼятистам покупцям можна хоч щодня, і транзакційні
   листи від цього не постраждають.

   ПОНЯТТЯ. Контакт — людина, одна на всю команду за поштою.
   Сегмент — внутрішній ярлик «кому я хочу написати»; покупець
   його не бачить. Розсилка прикріплюється до сегмента.

   Audiences, про які пише половина інтернету, ЗАСТАРІЛІ — Resend
   сам радить Segments, і POST /broadcasts вже приймає лише
   segment_id.

   ЛИСТ ЗБИРАЄ ВОРКЕР. З адмінки приходять тема, кілька абзаців і
   (за бажанням) кнопка з промокодом — а не готовий HTML. Причин
   дві. Перша: лист гарантовано лишається схожим на REYTER.
   Друга, важливіша: посилання на відписку Resend САМ не додає —
   API мовчки прийме розсилку без нього. Тут воно є завжди, і
   надіслати лист без відписки через цей воркер неможливо.
   ============================================================ */

const RESEND_API = 'https://api.resend.com';
/* Скільки контактів вміщає безкоштовний тариф. Тисяча перша
   створиться нормально — впаде вже надсилання, і впаде цілком:
   не «перші тисяча дійшли», а жоден. Тому межу тримаємо в себе. */
const CONTACTS_MAX = 1000;
/* Одна група на всі розсилки: безкоштовний тариф дає три, тож
   заводити нову під кожен лист не можна. Перед кожним
   надсиланням вона зводиться рівно до поточного добору. */
const SEGMENT_NAME = 'REYTER · розсилка';

async function resendCall(env, path, init) {
  try {
    const res = await fetch(RESEND_API + path, {
      ...init,
      headers: {
        Authorization: 'Bearer ' + env.RESEND_KEY,
        'Content-Type': 'application/json',
        ...(init && init.headers)
      }
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { message: 'немає звʼязку з Resend' } };
  }
}

/* Абзац листа. Розмітку з адмінки не пускаємо: усе, що прийшло,
   екранується, а переносами рядків керуємо самі. */
function mailParagraphs(text) {
  return String(text == null ? '' : text)
    .slice(0, 4000)
    .split(/\n{2,}/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map(
      (x) =>
        '<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#171b26">' +
        esc(x).replace(/\n/g, '<br>') +
        '</p>'
    )
    .join('');
}

/** Лист розсилки. Той самий вигляд, що й решта листів магазину:
 *  синя шапка з логотипом, білий аркуш, темний підвал. */
function broadcastHTML(d) {
  const en = d.lang === 'en';
  const site = 'https://reyter.men/' + (en ? '?lang=en' : '');
  /* Імʼя підставляє сам Resend, і саме в ТРИ фігурні дужки: з
     двома змінна поїде в лист текстом. Запасне слово обовʼязкове —
     у покупця з кабінету імені може не бути зовсім, і без нього
     вийшло б «Вітаємо, !». */
  const hello = en ? 'Hi {{{contact.first_name|there}}}' : 'Вітаємо, {{{contact.first_name|друже}}}';
  const bye = en ? 'Unsubscribe' : 'Відписатися від розсилки';
  const why = en
    ? 'You are receiving this because you shopped at REYTER or joined our loyalty programme.'
    : 'Ви отримали цей лист, бо купували в REYTER або вступили в програму лояльності.';

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden">' +

        '<tr><td style="background:' + BLUE + ';padding:30px 24px;text-align:center">' +
          '<img src="' + LOGO + '" alt="REYTER" width="190" ' +
            'style="display:block;margin:0 auto;max-width:190px;height:auto">' +
        '</td></tr>' +

        (d.image
          ? '<tr><td><img src="' + esc(clip(d.image, 400)) + '" alt="" width="600" ' +
              'style="display:block;width:100%;max-width:600px;height:auto"></td></tr>'
          : '') +

        '<tr><td style="padding:30px 26px 6px">' +
          (d.title
            ? '<h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:' + INK + '">' +
                esc(clip(d.title, 120)) + '</h1>'
            : '') +
          '<p style="margin:0 0 14px;font-size:15px;color:#171b26">' + hello + '!</p>' +
          mailParagraphs(d.text) +
        '</td></tr>' +

        (d.code
          ? '<tr><td style="padding:6px 26px 0;text-align:center">' +
              '<div style="display:inline-block;border:2px dashed ' + BLUE + ';border-radius:14px;' +
                'padding:14px 26px;background:rgba(1,74,173,.05)">' +
                '<div style="font-size:24px;font-weight:800;letter-spacing:.14em;color:' + BLUE + '">' +
                  esc(clip(d.code, 30)) + '</div>' +
                (d.codeNote
                  ? '<div style="font-size:13px;color:#6e6a5e;margin-top:6px">' +
                      esc(clip(d.codeNote, 120)) + '</div>'
                  : '') +
              '</div></td></tr>'
          : '') +

        '<tr><td style="padding:22px 26px 8px;text-align:center">' +
          '<a href="' + esc(clip(d.url, 300) || site) + '" ' +
            'style="display:inline-block;background:' + BLUE + ';color:#ffffff;text-decoration:none;' +
            'font-size:15px;font-weight:700;padding:13px 30px;border-radius:999px">' +
            esc(clip(d.button, 60) || (en ? 'Go to shop' : 'Перейти до магазину')) + '</a>' +
        '</td></tr>' +

        '<tr><td style="padding:26px 24px;background:' + INK + ';text-align:center">' +
          '<p style="margin:0 0 8px;font-size:15px;font-weight:700;color:#ffffff">' +
            (en ? 'Character is REYTER!' : 'Характер — це REYTER!') + '</p>' +
          '<p style="margin:0 0 12px;font-size:12px">' +
            '<a href="' + site + '" style="color:#ffffff;text-decoration:none">reyter.men</a>' +
            ' &nbsp;·&nbsp; ' +
            '<a href="https://www.instagram.com/reyter.ua/" style="color:#ffffff;text-decoration:none">Instagram</a>' +
          '</p>' +
          '<p style="margin:0;font-size:11px;color:rgba(255,255,255,.65);line-height:1.6">' + why + '<br>' +
            '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:rgba(255,255,255,.85)">' + bye + '</a>' +
          '</p>' +
        '</td></tr>' +

      '</table>' +
    '</div>'
  );
}

/** Імʼя на дві частини — Resend тримає їх окремо, а підставляє
 *  в лист саме перше. */
function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: '', last: '' };
  /* «Абрамова Анна Володимирівна» — у нас пишуть прізвище першим.
     Але вгадувати порядок не можна: звертання «Вітаємо,
     Абрамова» гірше за жодного імені. Тому беремо ДРУГЕ слово,
     коли слів три (класичне ПІБ), і перше в решті випадків. */
  if (parts.length >= 3) return { first: parts[1], last: parts[0] };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

/** Хто зараз у сегменті. Потрібно, щоб прибрати звідти тих,
 *  кому цього разу не пишемо. */
async function segmentPeople(env, segmentId) {
  const out = [];
  let after = '';
  /* Сторінками, поки є що читати. Стеля в десять кіл — щоб
     зіпсута відповідь не закрутила воркер назавжди. */
  for (let i = 0; i < 10; i++) {
    const r = await resendCall(
      env,
      '/segments/' + encodeURIComponent(segmentId) + '/contacts?limit=100' +
        (after ? '&after=' + encodeURIComponent(after) : ''),
      { method: 'GET' }
    );
    if (!r.ok) break;
    const rows = (r.data && r.data.data) || [];
    rows.forEach((x) => out.push(String(x.email || '').toLowerCase()));
    if (!r.data.has_more || !rows.length) break;
    after = rows[rows.length - 1].id;
  }
  return out;
}

/** Звести сегмент рівно до тих, кому пишемо цього разу.
 *
 *  Без цього розсилка «найціннішим» пішла б усім, кому писали
 *  минулого разу: контакти лишаються в сегменті назавжди. А
 *  безкоштовний тариф дає лише три сегменти, тож завести окремий
 *  на кожну розсилку не вийде — доводиться прибирати зайвих.
 *
 *  Прибираємо лише з СЕГМЕНТА, а не з бази: контакт зі своїм
 *  станом відписки лишається цілим. */
async function alignSegment(env, segmentId, wanted) {
  const keep = new Set(wanted.map((x) => String(x.email || '').toLowerCase()));
  const now = await segmentPeople(env, segmentId);
  let removed = 0;
  for (const mail of now) {
    if (keep.has(mail)) continue;
    const r = await resendCall(
      env,
      '/contacts/' + encodeURIComponent(mail) + '/segments/' + encodeURIComponent(segmentId),
      { method: 'DELETE' }
    );
    if (r.ok) removed += 1;
  }
  return removed;
}

/** Записати людей у сегмент.
 *
 *  По черзі, а не залпом: Resend обмежує частоту, і сотня
 *  одночасних запитів обернулась би половиною записаних контактів
 *  і жодного натяку про те, які саме загубились. */
async function syncContacts(env, segmentId, people) {
  let added = 0;
  let failed = 0;
  const errors = [];

  for (const raw of people.slice(0, CONTACTS_MAX)) {
    const email = String(raw && raw.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) continue;
    const who = splitName(raw && raw.name);

    const body = {
      email,
      first_name: clip(who.first, 60),
      last_name: clip(who.last, 60),
      segments: [{ id: segmentId }]
    };
    let r = await resendCall(env, '/contacts', { method: 'POST', body: JSON.stringify(body) });

    /* Контакт міг існувати ще з минулої розсилки. Тоді додаємо
       його в сегмент окремо — і НЕ чіпаємо прапорець відписки:
       людина, яка відписалась, має лишитись відписаною назавжди,
       хоч би скільки разів ми зводили список. */
    if (!r.ok) {
      r = await resendCall(
        env,
        '/contacts/' + encodeURIComponent(email) + '/segments/' + encodeURIComponent(segmentId),
        { method: 'POST' }
      );
    }

    if (r.ok) added += 1;
    else {
      failed += 1;
      if (errors.length < 5) {
        errors.push(email + ' — ' + clip((r.data && (r.data.message || r.data.name)) || 'відмова', 80));
      }
    }
  }

  return { added, failed, errors };
}

/* ============================================================
   ЗАПЛАНОВАНІ РОЗСИЛКИ
   ------------------------------------------------------------
   Пастка, через яку їх не можна було робити «як є». Розсилка в
   Resend посилається не на людей, а на СЕГМЕНТ — і читає, хто в
   ньому, у мить відправлення, а не в мить планування. А спільна
   група перед кожним надсиланням зводиться до нового добору.
   Тобто лист «найціннішим» на пʼятницю, після якого в середу
   пішла розсилка всім, у пʼятницю теж пішов би всім.

   Тому в кожної запланованої розсилки СВОЯ група, і ніхто, крім
   неї самої, її не чіпає. Після відправлення (або скасування)
   група прибирається: безкоштовний тариф дає лише три, і одна з
   них уже зайнята спільною. Контактів це не додає — людина одна
   на всю базу, скільки б груп її не містило, тож межа в тисячу
   людей не змінюється.

   Що розсилка запланована, памʼятає сам Resend (статус
   scheduled, і відправляє теж він). Ми памʼятаємо лише те, чого
   Resend не віддає назад: поля листа з адмінки, кого обрали, і
   яка група її. Лежить це в тому самому KV, що й контекст
   оплат, — під власним префіксом.

   ЩО Resend ДОЗВОЛЯЄ (документація, грудень 2026):
   - scheduled → POST /broadcasts/:id/cancel повертає її в
     чернетку, листи не йдуть;
   - чернетку можна PATCH-ити (тема, html, сегмент) і знову
     POST /broadcasts/:id/send зі scheduled_at;
   - DELETE scheduled-розсилки скасовує відправлення;
   - queued (уже відправляється) можна лише зупинити решту.
   ============================================================ */

const PLAN_PREFIX = 'mk-plan:';
/* Групи запланованих розсилок впізнаємо за назвою: спільна
   розсилка «зараз» їх не бере, а прибирання не чіпає жодних
   інших. */
const PLAN_SEGMENT = 'REYTER · план';
/* Не ближче: між натисканням і відправленням ще треба записати
   людей у групу. */
const PLAN_MIN_MS = 2 * 60 * 1000;
/* Resend не пише межі для розсилок. Для звичайних листів вона —
   30 днів; беремо її ж, щоб не дізнаватись про справжню з
   відмови. */
const PLAN_MAX_MS = 30 * 24 * 60 * 60 * 1000;
/* Ближче до відправлення змінювати вже не можна: Resend міг
   узяти розсилку в роботу, і правка розминулась би з листом. */
const PLAN_FREEZE_MS = 2 * 60 * 1000;

/** Час відправлення з адмінки: ISO, у майбутньому, не далі за
 *  межу. Повертає ISO або текст помилки. */
function planTime(at, now) {
  const t = Date.parse(String(at || ''));
  if (!Number.isFinite(t) || !/^\d{4}-\d{2}-\d{2}T/.test(String(at || ''))) {
    return { error: 'Не зрозуміли дату відправлення' };
  }
  if (t < now + PLAN_MIN_MS) return { error: 'Цей час уже минув або до нього менше двох хвилин — оберіть пізніший' };
  if (t > now + PLAN_MAX_MS + 60 * 1000) return { error: 'Наперед можна планувати не далі ніж на 30 днів' };
  return { iso: new Date(t).toISOString() };
}

/** Поля листа, як їх написали в адмінці. Resend віддає назад лише
 *  готовий html, з якого форму вже не відновиш. */
function planLetter(d) {
  return {
    subject: clip(d.subject, 180).trim(),
    title: clip(d.title, 120),
    text: clip(d.text, 4000),
    button: clip(d.button, 60),
    url: clip(d.url, 300),
    code: clip(d.code, 30),
    codeNote: clip(d.codeNote, 120),
    image: clip(d.image, 400)
  };
}

/** Кого обрали — щоб «Змінити» відкрило ту саму групу. */
function planWho(d) {
  return {
    who: clip(d.who, 30),
    loyal: clip(d.loyal, 10),
    one: clip(d.one, 200).trim().toLowerCase(),
    audience: clip(d.audience, 160)
  };
}

/** Що спільне для створення й зміни: людей не більше межі, тема
 *  й текст є, у листі є відписка. */
function planCheck(d, people) {
  if (!people.length) return 'Нема кому писати';
  if (people.length > CONTACTS_MAX) {
    return 'Отримувачів ' + people.length + ', а безкоштовний тариф вміщає ' + CONTACTS_MAX +
      '. Resend відмовив би всій розсилці, а не зайвим.';
  }
  if (!clip(d.subject, 180).trim()) return 'Порожня тема листа';
  if (!String(d.text || '').trim()) return 'Порожній текст листа';
  if (!broadcastHTML(d).includes('{{{RESEND_UNSUBSCRIBE_URL}}}')) {
    return 'У листі немає посилання на відписку — надсилати не можна';
  }
  return '';
}

function resendWhy(r, fallback) {
  return clip((r && r.data && (r.data.message || r.data.name)) || fallback, 200);
}

async function planGet(env, id) {
  return env.CAPI_PENDING.get(PLAN_PREFIX + id, 'json');
}

async function planPut(env, rec) {
  await env.CAPI_PENDING.put(PLAN_PREFIX + rec.id, JSON.stringify(rec));
}

/** Прибрати сліди розсилки, яка вже пішла чи скасована: її групу
 *  і запис. Групу — лише якщо вона справді наша (назва з
 *  PLAN_SEGMENT), бо видалення сегмента в чужій групі прибрало б
 *  людей із чужої розсилки. */
async function planForget(env, rec) {
  if (rec && rec.segmentId) {
    const seg = await resendCall(env, '/segments/' + encodeURIComponent(rec.segmentId), { method: 'GET' });
    const name = String((seg.data && seg.data.name) || '');
    if (seg.ok && name.startsWith(PLAN_SEGMENT)) {
      await resendCall(env, '/segments/' + encodeURIComponent(rec.segmentId), { method: 'DELETE' });
    }
  }
  if (rec && rec.id) await env.CAPI_PENDING.delete(PLAN_PREFIX + rec.id);
}

/** Усі заплановані, з тим, що про кожну каже Resend зараз.
 *  Заразом прибирає ті, що вже пішли: інакше їхні групи
 *  займали б місце, якого на безкоштовному тарифі три. */
async function planList(env) {
  const out = [];
  let cursor;
  const keys = [];
  for (let i = 0; i < 5; i++) {
    const page = await env.CAPI_PENDING.list({ prefix: PLAN_PREFIX, cursor });
    (page.keys || []).forEach((k) => keys.push(k.name));
    if (page.list_complete !== false || !page.cursor) break;
    cursor = page.cursor;
  }

  for (const key of keys.slice(0, 40)) {
    const rec = await env.CAPI_PENDING.get(key, 'json');
    if (!rec || !rec.id) continue;
    const r = await resendCall(env, '/broadcasts/' + encodeURIComponent(rec.id), { method: 'GET' });
    const status = r.ok ? String((r.data && r.data.status) || '') : '';
    /* Пішла, скасована в кабінеті Resend або видалена там — більше
       не запланована. Прибираємо лише на ВІДПОВІДЬ Resend, не на
       обірваний звʼязок: інакше збій мережі стер би живу
       розсилку зі списку, і змінити її вже не було б як. */
    if (status === 'sent' || status === 'canceled' || r.status === 404) {
      await planForget(env, rec);
      continue;
    }
    out.push({
      ...rec,
      /* scheduled — чекає; draft — знята з розкладу й сама не
         піде (лишилась після невдалої зміни); queued — уже
         відправляється. */
      status: status || 'unknown'
    });
  }

  out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return out;
}


/* ============================================================
   ПОДАРУНКОВИЙ СЕРТИФІКАТ
   ------------------------------------------------------------
   Коди й залишки живуть у реєстрі (gifts.js), гроші — у банку, а
   тут — розмова між ними. Правило одне: реєстр вірить лише сумі,
   яку банк назвав на НАШ запит нашим токеном, і лише за номером
   замовлення. Браузер може прислати будь-який кошик під будь-яким
   номером — на код чи залишок це не впливає.

   Вебхук — теж лише привід спитати. Підпис доводить, що писав
   банк, а не що рахунок наш: ключ у банку один на всіх, і чужий
   рахунок із нашим номером та нашою адресою він підпише так само.

   Реєстр може не відповісти. Звичайні оплати тоді йдуть так, ніби
   його й не було. А для номера, за яким сертифікат може стояти,
   «не знаю» — це не «не оплачено»: рахунок на повну ціну взяв би
   гроші вдруге, тож просимо зачекати.
   ============================================================ */

const GIFT_OFF = 'Сертифікати зараз недоступні. Спробуйте за кілька хвилин';
const LATER = 'Спробуйте за кілька хвилин';
const TRY_AGAIN = 'Замовлення щойно змінилось. Спробуйте ще раз';
const BANK_SILENT = 'Банк не відповів, що з попереднім рахунком. Спробуйте за хвилину';
const NO_STATEMENT = 'Банк не відповів, тож рахунку поки немає. Спробуйте за хвилину';
/** Стільки чекаємо на виписку перед рахунком: сайт терпить довше. */
const BILL_MS = 25_000;
const GIFT_STOPPED = 'Сертифікати тимчасово недоступні. Спробуйте трохи згодом';
/** Вимикач власника на випадок біди з реєстром: спиняє покупців, а
 *  адмінка, новини й звичайні замовлення працюють далі. */
const giftStopped = (env) => !!String(env.GIFT_STOP || '').trim();
/** Стани, у яких гроші вже в дорозі: такий рахунок не чіпаємо. */
const PAYING = ['success', 'hold', 'processing'];
/** Бронь без рахунку, старша за це, — покинута. */
const ORPHAN_MS = 2 * 60_000;
/** Скільки разів поспіль питати реєстр, звільняючи чужі броні: за раз
 *  він називає двадцять, а довше людина біля кнопки не чекатиме. */
const FREE_ROUNDS = 10;
const SPEND_RE = /^R-\d{6}-\d{5}$/;
/** Номер замовлення, з яким приходить браузер. */
const NUM_RE = /^[A-Za-z0-9-]{1,40}$/;

function isGiftNum(num) {
  return String(num || '').startsWith('G-');
}

/** Чи може за номером стояти сертифікат. Решта — майже ніколи:
 *  виняток — ручне списання з адмінки. */
function mayGift(num) {
  return isGiftNum(num) || SPEND_RE.test(num);
}

/** 067… і +38067… — та сама людина. */
const phone9 = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-9);

function giftAdmin(env, d) {
  return !!env.ADMIN_KEY && d.key === env.ADMIN_KEY;
}

/* Пробіли нерозривні: на телефоні «−1» лишалось у рядку, а
   «000 грн» їхало в наступний. Двійник — uah у gifts.js. */
const grouped = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+$)/g, '\u00a0');
function uah(n, lang) {
  return lang === 'en' ? 'UAH\u00a0' + grouped(n) : grouped(n) + '\u00a0грн';
}

/** Операція реєстру. Не кидає ніколи: down — «не відповів», і що з
 *  цим робити, вирішує той, хто кличе. Повторювати безпечно: кожна
 *  операція з тим самим номером дає той самий підсумок. Виняток —
 *  повернення (back і refund), їх кличемо рівно раз.
 *
 *  Разом із відповіддю реєстр віддає новини, які час сказати
 *  магазинові, — кажемо їх тут-таки, хоч би хто питав. */
async function giftLedger(env, ctx, op, data, { tries = 1, ms = 2500 } = {}) {
  if (!env.GIFTS) return { down: true, absent: true };
  let why = '';
  for (let i = 0; i < tries; i++) {
    try {
      const stub = env.GIFTS.get(env.GIFTS.idFromName('main'), { locationHint: 'eeur' });
      const res = await stub.fetch('https://gifts/', {
        method: 'POST',
        body: JSON.stringify({ ...data, op }),
        signal: AbortSignal.timeout(ms)
      });
      if (res.ok) {
        const { news = [], ...r } = await res.json();
        if (news.length) ctx.waitUntil(giftSay(env, ctx, news));
        return r;
      }
      why = 'код ' + res.status;
    } catch (e) {
      why = clip(e && e.message ? e.message : String(e || ''), 180);
    }
  }
  console.error('gift_ledger_down', { op, why });
  return { down: true };
}

const ASKS = new Map();
/** Адреса для лічильника. В IPv6 одна людина має цілу мережу /64 —
 *  і з лічбою за повною адресою межі для неї не було б. */
function whose(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip.split(':').pop();
  const [a, b] = ip.toLowerCase().split('::');
  const head = a ? a.split(':') : [];
  const tail = b ? b.split(':') : [];
  const all = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

const fromOf = (request) => whose(request.headers.get('CF-Connecting-IP') || '');
const askedBy = (kind, request) => kind + ':' + fromOf(request);
/** Лічильник за адресою, запитів на хвилину. Той самий розмін, що й
 *  у tooOften: памʼять ізолята, а не сховище. */
function tooMany(kind, request, top = 20) {
  const now = Date.now();
  const key = askedBy(kind, request);
  if (ASKS.size > 2000) ASKS.clear();
  const live = (ASKS.get(key) || []).filter((t) => now - t < 60_000);
  if (live.length >= top) return true;
  ASKS.set(key, [...live, now]);
  return false;
}

/** Питали про справжній номер — це не вгадування. Кабінет питає так
 *  про кожне замовлення покупця, і лічити їх йому не можна. */
function known(kind, request) {
  const live = ASKS.get(askedBy(kind, request));
  if (live) live.pop();
}

/* ---------- Гроші ---------- */

/** Виписка → рахунки за номером замовлення. Map, а не обʼєкт: номер
 *  приходить ззовні, і «constructor» — теж номер. */
function paysByNum(list) {
  const out = new Map();
  for (const x of list || []) {
    const ref = String(x.reference || '');
    const pay = payOf(x);
    if (!ref || !pay.paid) continue;
    if (!out.has(ref)) out.set(ref, []);
    out.get(ref).push(pay);
  }
  return out;
}

/** Чи підтверджує банк те, про що написав. Після повернення стан
 *  буває різним — головне, що воно там уже видно. */
function bankAgrees(inv, w) {
  if (w.status === 'reversed') {
    const back = refundedKop(inv);
    /* Друге повернення, а банк показує лише перше: реєстр записав би
       менше, ніж пішло, і сертифікат лишився б живим. Чекати на це
       варто тільки там, де сертифікат може бути. */
    if (mayGift(String(w.reference || '')) && back < saidKop(w)) return false;
    return inv.status === 'reversed' || (inv.status === 'success' && back > 0);
  }
  return inv.status === 'success' || inv.status === 'reversed';
}

/** Лист банку → реєстр. Сума — та, яку банк назвав на наш запит.
 *  Приносимо один рахунок, решта в реєстрі вже є або прийде своїм
 *  листом. unsure — банк листа ще не підтвердив, і грошей не
 *  записано. */
async function giftCredit(env, ctx, w, { ledger, ...look } = {}) {
  const invoiceId = clip(w.invoiceId, 60);
  const ref = String(w.reference || '');
  const bank = await ownInvoice(env, invoiceId, { ...look, fits: (x) => bankAgrees(x, w) });
  if (bank === 'foreign') return { bank, gift: { kind: '' } };
  if (!bank || !bankAgrees(bank, w)) return { bank, gift: { kind: '', unsure: true } };
  if (!ref || String(bank.reference || '') !== ref) return { bank, gift: { kind: '' } };
  const gift = await giftLedger(env, ctx, 'bank', {
    orderNum: ref, list: [{ ...payOf({ ...bank, invoiceId }), sure: true }], who: 'bank'
  }, ledger);
  return { bank, gift };
}

/** Стан рахунку або '?', коли банк не сказав. num — для кого питаємо:
 *  рахунок за чужу купівлю сертифіката — 'foreign'. */
async function invoiceState(env, id, num) {
  const r = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(id), { method: 'GET' });
  // такого рахунку банк уже не знає — отже, і заплатити за ним не можна
  if (r.status === 400 || r.status === 404) return 'expired';
  const ref = String((r.data && r.data.reference) || '');
  if (r.ok && num != null && ref !== num && isGiftNum(ref)) return 'foreign';
  // гроші за ним уже віддали всі, і вдруге його не оплатити
  const pay = payOf(r.data);
  if (r.ok && pay.paid > 0 && pay.back >= pay.paid) return 'expired';
  return r.ok ? String(r.data.status || '?') : '?';
}

/** Погасити рахунок. '' — мертвий, інакше стан, у якому гроші вже в
 *  дорозі, або '?' — банк не сказав. Видалення може не вдатись саме
 *  тому, що між двома запитами людина заплатила, — тоді перепитуємо.
 *
 *  num — коли рахунок назвав браузер. Номер купівлі G-… вгадується, а
 *  за ним воркер віддає її сторінку оплати, тож чужого такого рахунку
 *  не чіпаємо: інакше його гасили б просто під час оплати. */
async function killInvoice(env, id, num) {
  let state = await invoiceState(env, id, num);
  if (state !== 'created' && state !== 'failure') return PAYING.includes(state) || state === '?' ? state : '';
  const gone = await monoCall(env, '/invoice/remove', { method: 'POST', body: JSON.stringify({ invoiceId: id }) });
  if (gone.ok) return '';
  state = await invoiceState(env, id);
  if (PAYING.includes(state)) return state;
  return state === 'created' || state === '?' ? '?' : '';
}

function alreadyPaying(invoiceId, state) {
  return {
    paidAlready: true,
    status: state,
    error: 'За цим замовленням уже платили (рахунок ' + invoiceId + ', стан «' + state + '»). Новий рахунок не виставлено.'
  };
}

/** Рахунок, про який знає реєстр. Не записали — гасимо: живий
 *  рахунок, якого ніхто не памʼятає, потім не погасити.
 *  strict — чи обовʼязковий запис (для звичайної оплати — ні). */
async function openInvoice(env, ctx, bill, rev, strict) {
  const made = await monoInvoice(env, bill);
  if (!made.ok || rev == null) return made;
  const mark = await giftLedger(env, ctx, 'invoice', {
    orderNum: bill.num, invoiceId: made.invoiceId, page: made.pageUrl, rev
  }, { tries: 2 });
  if (mark.ok || (mark.down && !strict)) return made;
  await killInvoice(env, made.invoiceId);
  return { ok: false, billed: true, stale: !mark.down, error: mark.down ? GIFT_OFF : TRY_AGAIN };
}

/* ---------- Купівля ---------- */

function giftBill(cert, lang) {
  const en = (lang || cert.info.lang) === 'en';
  const fee = cert.kind === 'print'
    ? (en ? 'Printing' : 'Друк сертифіката')
    : (en ? 'Preparing the digital gift card' : 'Оформлення електронного сертифіката');
  const goods = cert.nominal + cert.fee;
  return {
    lines: [
      { id: 'GIFT-CARD', name: en ? 'Gift card' : 'Подарунковий сертифікат', size: '', price: cert.nominal, qty: 1 },
      { id: 'GIFT-FEE', name: fee, size: '', price: cert.fee, qty: 1 }
    ],
    goods, discount: 0, promoOff: 0, loyalty: 0, shipping: cert.shipping, total: goods + cert.shipping
  };
}

async function giftBuyNow(env, ctx, request, d) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  if (giftStopped(env)) return fail('off', GIFT_STOPPED);
  if (!env.MONO_TOKEN) return fail('bank', 'Оплата зараз недоступна. Напишіть нам');
  const num = clip(d.orderNum, 40).trim();
  // межа — ДО реєстру: немає рахунку — не треба й рядка
  const slot = tooOften(num, fromOf(request), SEEN_BUYS);
  if (slot.error) return fail('often', slot.error);
  const res = await giftBuyBill(env, ctx, request, d, num, slot);
  slot.free();
  return res;
}

async function giftBuyBill(env, ctx, request, d, num, slot) {
  const fail = (reason, error) => ({ ok: false, reason, error });

  const who = (x) => (x && typeof x === 'object'
    ? { name: clip(x.name, 200), phone: clip(x.phone, 60), email: clip(x.email, 200) } : {});
  const ask = {
    orderNum: num, nominal: d.nominal, kind: d.kind, toName: clip(d.toName, 200), who: d.who, receiver: who(d.receiver),
    via: d.via, at: clip(d.at, 300), shipping: d.shipping, buyer: who(d.buyer), delivery: clip(d.delivery, 400),
    comment: clip(d.comment, 1000), lang: d.lang
  };
  const row = await giftLedger(env, ctx, 'create', ask, { tries: 2 });
  if (row.down) return fail('off', GIFT_OFF);
  if (!row.ok) return fail(row.reason, row.error);

  /* Людина змінила форму після рахунку: старий гасимо, інакше живі
     обидва. Номер і рахунок чужої купівлі можна дізнатись, тож право на
     це має той, чий телефон або пошта там записані: виправити людина
     могла щось одне. */
  const old = d.replaces && typeof d.replaces === 'object' ? d.replaces : {};
  const prev = clip(old.orderNum, 40).trim();
  const dead = clip(old.invoiceId, 60).trim();
  if (dead && isGiftNum(prev) && prev !== num) {
    const stop = async (body) => {
      await giftLedger(env, ctx, 'drop', { orderNum: num, rev: row.rev });
      return { ok: false, ...body };
    };
    const was = await giftLedger(env, ctx, 'order', { orderNum: prev }, { tries: 2 });
    if (was.down) return stop({ reason: 'off', error: GIFT_OFF });
    const him = was.cert ? was.cert.info.buyer : {};
    const me = row.cert.info.buyer;
    const hers = phone9(him.phone) === phone9(me.phone) ||
      (!!me.email && String(him.email).toLowerCase() === me.email.toLowerCase());
    if (was.cert && hers && was.invoice === dead && ['waiting', 'active'].includes(was.cert.state)) {
      const state = was.cert.state === 'active' ? 'success' : await killInvoice(env, dead);
      if (state === '?') return stop({ reason: 'bank', error: BANK_SILENT });
      if (state) {
        return stop({
          paidAlready: true, orderNum: prev,
          error: 'Попередній сертифікат уже оплачено або оплата ще йде — другий рахунок не виставлено'
        });
      }
    }
  }

  const bill = giftBill(row.cert, d.lang);
  const made = await openInvoice(env, ctx, {
    ...bill, num, lang: d.lang, hook: new URL(request.url).origin + '/mono'
  }, row.rev, true);
  if (made.ok || made.billed) slot.bill();
  if (!made.ok) {
    await giftLedger(env, ctx, 'drop', { orderNum: num, rev: row.rev });
    return fail(made.stale || made.error === GIFT_OFF ? 'off' : 'bank', made.error);
  }

  try {
    await rememberMetaPurchase(env, request, {
      orderNum: num, to: row.cert.info.buyer.email, phone: row.cert.info.buyer.phone, meta: d.meta
    }, bill, made.invoiceId, 'pay-create');
  } catch (e) {
    console.error('meta_capi_context_failed', { message: clip(e && e.message ? e.message : String(e || ''), 180) });
  }
  /* Кабінет — лише за першою формою під цим номером. Повторити чужу, знаючи
     телефон, можна й зі своїм входом, і код ліг би не тому. */
  if (row.first && d.idToken && row.cert.info.who === 'self') ctx.waitUntil(giftOwn(env, ctx, num, made.invoiceId, d.idToken));
  return {
    ok: true, orderNum: num, invoiceId: made.invoiceId, pageUrl: made.pageUrl, amount: bill.total,
    nominal: row.cert.nominal, fee: row.cert.fee, shipping: row.cert.shipping
  };
}

/** Купував собі, увійшовши, — сертифікат ляже в його кабінет. Рахунок
 *  на це не чекає, і зламати купівлю це не може. */
async function giftOwn(env, ctx, orderNum, invoice, idToken) {
  let who = await whoIs(idToken);
  if (who.down) who = await whoIs(idToken);
  if (who.uid) await giftLedger(env, ctx, 'own', { orderNum, invoice, uid: who.uid }, { tries: 2 });
}

/* ---------- Кабінет покупця ---------- */

/** Мої сертифікати. Код — це гроші, тож показуємо його лише тому, чий
 *  вхід довела база; телефон і пошта з форми дають саму підказку. */
async function giftMine(env, ctx, request, d) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  const often = fail('often', 'Забагато спроб. Зачекайте хвилину.');
  if (giftStopped(env)) return fail('off', GIFT_STOPPED);
  const phone = clip(d.phone, 60).trim();
  const email = clip(d.email, 200).trim();
  if ((phone || email) && tooMany('hint', request, 10)) return often;
  let who = { uid: '', mail: '', verified: false };
  if (d.idToken) {
    who = await giftWho(request, d.idToken);
    if (who.often) return often;
    if (who.bad) return fail('auth', SIGN_IN);
    if (who.down) return fail('off', BASE_SILENT);
  }
  const r = await giftLedger(env, ctx, 'wallet', { uid: who.uid, mail: who.verified ? who.mail : '', phone, email }, { tries: 2 });
  if (!r.ok) return fail('off', GIFT_OFF);
  return { ok: true, verified: who.verified, certs: r.certs, hint: r.hint };
}

/** Місце в лічильнику займаємо ДО бази, а справжній токен його звільняє:
 *  інакше сотня підробок разом пішла б у базу, поки жодної не злічено. */
async function giftWho(request, idToken) {
  if (tooMany('token', request, 10)) return { often: true };
  const who = await whoIs(idToken);
  if (!who.bad) known('token', request);
  return who;
}

async function giftKeep(env, ctx, request, d) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  const often = fail('often', 'Забагато спроб. Зачекайте хвилину.');
  if (giftStopped(env)) return fail('off', GIFT_STOPPED);
  if (!d.idToken) return fail('auth', SIGN_IN);
  const who = await giftWho(request, d.idToken);
  if (who.often) return often;
  if (who.bad) return fail('auth', SIGN_IN);
  if (who.down) return fail('off', BASE_SILENT);
  const r = await giftLedger(env, ctx, 'keep', { uid: who.uid, mail: who.verified ? who.mail : '', code: clip(d.code, 60) }, { tries: 2 });
  // той самий лічильник, що й у gift-check: інакше вгадували б тут
  if (['shape', 'missing'].includes(r.reason) && tooMany('check', request)) return often;
  if (r.ok) return { ok: true, had: r.had, cert: r.cert };
  return fail(r.down ? 'off' : r.reason, r.down ? GIFT_OFF : r.error);
}

/* ---------- Оплата сертифікатом ---------- */

/** Відмова реєстру → те, що почує сайт. */
function giftWhy(r) {
  const known = ['shape', 'missing', 'blocked', 'empty', 'num'].includes(r.reason);
  if (known) return { reason: r.reason, left: r.left || 0, error: r.error, ...(r.gone ? { gone: true } : {}) };
  const error = r.reason === 'bank' ? BANK_SILENT : r.reason === 'often' ? r.error : r.reason ? TRY_AGAIN : GIFT_OFF;
  return { reason: 'off', left: 0, error };
}

/** Бронь за замовленням. Якщо грошей забракло, а їх тримають чужі
 *  неоплачені замовлення, — питаємо банк, чи не покинуті вони, і
 *  пробуємо ще раз. */
async function giftHold(env, ctx, ask, dead, pays) {
  let r = {};
  const free = giftFreer(env, ctx, pays);
  for (let i = 0; i < FREE_ROUNDS; i++) {
    r = await giftLedger(env, ctx, 'hold', { ...ask, dead, who: 'pay' }, { tries: 2 });
    if (r.reason === 'busy') {
      const state = await killInvoice(env, r.invoice);
      if (PAYING.includes(state)) return { ok: false, paying: state, invoice: r.invoice };
      if (state) return { ok: false, reason: 'bank' };
      dead = r.invoice;
      continue;
    }
    if (!(await free(r.others))) break;
  }
  if (r.reason === 'empty' && (r.others || []).length) {
    r.error = 'Гроші цього сертифіката тримає інше замовлення, яке саме оплачують. Спробуйте за кілька хвилин';
  }
  return r;
}

/** Звільняти чужі броні, порція за порцією: true — щось звільнилось,
 *  питайте реєстр ще раз. Спершу ті, за якими немає рахунку: про них
 *  банк не питаємо, і їх може бути скільки завгодно. До живих рахунків
 *  доходить, лише коли цього не досить, і тільки раз: кожен — це два
 *  запити в банк, а їх у воркера на один виклик пʼятдесят. */
function giftFreer(env, ctx, pays) {
  let asked = false;
  const settled = new Set();
  const paid = async (o) => {
    const list = pays.get(o.orderNum) || [];
    if (!list.some((x) => x.paid > x.back)) return false;
    // насправді оплачено, просто вебхук не дійшов
    if (!settled.has(o.orderNum)) await giftSettle(env, ctx, o.orderNum, list, 'pay');
    settled.add(o.orderNum);
    return true;
  };
  const release = async (o) => {
    const r = await giftLedger(env, ctx, 'release', {
      orderNum: o.orderNum, dead: o.invoice, rev: o.rev, who: 'pay'
    }, { tries: 2 });
    return !!(r.ok && r.changed);
  };
  return async (others = []) => {
    /* Без рахунку — замовлення, яке не дооформили. Та сама людина
       почала спочатку — чекати нема кого; чужа, може, ще заповнює. */
    const idle = others.filter((o) => !o.invoice && (o.same || o.age >= ORPHAN_MS));
    const gone = await Promise.all(idle.map(async (o) => !(await paid(o)) && release(o)));
    if (gone.includes(true)) return true;
    if (asked) return false;
    const billed = others.filter((o) => o.invoice).slice(0, 5);
    asked = billed.length > 0;
    let freed = false;
    for (const o of billed) {
      if (!(await paid(o)) && !(await killInvoice(env, o.invoice)) && (await release(o))) freed = true;
    }
    return freed;
  };
}

/** Попередні спроби тієї самої покупки, як їх назвав сайт. Без жодного
 *  коду реєстру питати нема про що. */
function giftOlds(d, num) {
  const olds = [].concat(d.replaces || []).slice(-10)
    .map((x) => ({ orderNum: clip(x && x.orderNum, 40).trim(), code: clip(x && x.code, 60).trim() }))
    .filter((x) => NUM_RE.test(x.orderNum) && !isGiftNum(x.orderNum) && x.orderNum !== num);
  return olds.some((x) => x.code) ? olds : [];
}

/** Та сама покупка під новим номером: старі гасимо ДО броні й рахунку,
 *  інакше за неї заплатять двічі. null — шлях вільний; інакше —
 *  відмова. Рахунок, за яким саме платять, не чіпаємо. */
async function giftReplace(env, ctx, num, olds, pays, sure) {
  const before = (orderNum, paid) => ({
    reason: 'before', before: { orderNum, paid },
    error: paid ? 'Попереднє замовлення №' + orderNum + ' уже оформлено й сплачено'
      : 'За попереднім замовленням №' + orderNum + ' саме йде оплата. Зачекайте хвилину'
  });
  const off = (error) => ({ giftError: true, reason: 'off', error });
  const seen = olds.map((x) => [x.orderNum, pays.get(x.orderNum) || []]);
  const dead = [];
  for (let i = 0; i < 12; i++) {
    const r = await giftLedger(env, ctx, 'replace', { by: num, olds, seen, sure, dead }, { tries: 2 });
    if (r.ok) return null;
    if (r.gone) return { reason: 'num', gone: true, error: r.error };
    if (r.reason === 'before') return before(r.orderNum, r.paid);
    // про спробу карткою знає лише банк, а він промовчав
    if (r.reason === 'look') return off(BANK_SILENT);
    if (r.reason !== 'busy') return off(LATER);
    const state = await killInvoice(env, r.invoice);
    if (PAYING.includes(state)) return before(r.orderNum, state === 'success');
    if (state) return off(BANK_SILENT);
    dead.push(r.invoice);
  }
  return off(TRY_AGAIN);
}

/** Рахунки за номером, які щойно показала виписка, — у реєстр. */
function giftSettle(env, ctx, orderNum, list, who) {
  return giftLedger(env, ctx, 'bank', { orderNum, list, who }, { tries: 2 });
}

/** Скільки сертифікат закрив у цьому замовленні — без коду. */
function giftShare(book) {
  return { off: book.spend.amount - book.spend.returned, left: book.left };
}

/** Чи оплачено — за тим, що знає реєстр. Дивимось, чи внесли всю
 *  суму, а не скільки лишилось: часткове повернення не робить
 *  замовлення неоплаченим. */
function giftPaid({ cert, spend }) {
  if (cert) return { paid: cert.state === 'active', refunded: cert.took > 0 && cert.got <= 0, amount: cert.got };
  const { state, due, took, got, returned } = spend;
  const whole = state === 'spent' ? due : state === 'back' ? spend.plain || spend.amount + due : Infinity;
  return {
    paid: (state === 'spent' && due === 0) || (got > 0 && took >= whole),
    refunded: got <= 0 && (took > 0 || returned > 0) && !(state === 'spent' && due === 0),
    amount: got
  };
}

/* ---------- Новини для магазину ---------- */

/** Дописка до новини про гроші, коли реєстр їх не записав. */
function giftWarning(ref, gift, status) {
  if (gift.unsure) {
    if (!isGiftNum(ref)) return '\n🎁 Тут є сертифікат — його запис оновиться, щойно банк підтвердить гроші';
    return status === 'reversed'
      ? '\n⚠️ Сертифікат ще не заблоковано. Якщо кошти справді повернуто — заблокуйте його в адмінці'
      : '\n⚠️ Банк не підтвердив оплату — коду ще немає. Він зʼявиться сам, щойно банк відповість';
  }
  if (isGiftNum(ref)) {
    if (gift.down) {
      return '\n⚠️ Реєстр сертифікатів не відповів — ' + (status === 'reversed'
        ? 'сертифікат ще не заблоковано. Перевірте його в адмінці'
        : 'коду ще немає. Відкрийте замовлення в адмінці за кілька хвилин');
    }
    if (!gift.kind) return '\n⚠️ Цього номера немає в реєстрі сертифікатів — код не створено';
  }
  return gift.down && !gift.absent
    ? '\n⚠️ Реєстр сертифікатів не відповів. Якщо тут платили сертифікатом — перевірте в адмінці'
    : '';
}

/** Закритим кодом уже платили: які замовлення спинити. Списані й ті,
 *  що ще чекають доплати; найновіші, не більше трьох. */
function giftPaidFor(n) {
  if (!n.paidFor) return '';
  return '\nНим платили: ' + n.paidFor.map((x) => '№' + clip(x.orderNum, 40) + ' — ' + uah(x.sum) +
    (x.held ? ' (ще не списано)' : '')).join(', ') + '. Перевірте, перш ніж відправляти';
}

function giftAfterRefund(gift) {
  if (isGiftNum(gift.orderNum) && gift.cert.code) {
    return '\n🎁 Сертифікат ' + gift.cert.code + (gift.cert.state === 'blocked'
      ? ': заблоковано' + (gift.cert.note ? '. ' + gift.cert.note : '') + giftPaidFor(gift)
      : ': діє далі, на балансі ' + uah(gift.cert.left + gift.cert.held));
  }
  if (gift.spend && gift.spend.state === 'spent') {
    return '\n🎁 Із сертифіката ' + gift.spend.code + ' списано ' + uah(gift.spend.amount - gift.spend.returned) +
      ' — якщо замовлення скасовано, поверніть їх в адмінці';
  }
  return '';
}

/** Код народився: усе, що треба для макета, одним повідомленням. */
function giftBornText(c) {
  const i = c.info;
  const L = [
    '💳 ОПЛАЧЕНО ' + uah(c.took),
    '🎁 СЕРТИФІКАТ №' + c.orderNum,
    '',
    'Код: ' + c.code,
    'Номінал: ' + uah(c.nominal),
    'На імʼя: ' + c.toName
  ];
  if (c.kind === 'print') {
    L.push('🖨 Друкований → ' + (i.delivery || 'адресу дивіться в замовленні'));
    if (i.receiver) L.push('Отримувач: ' + i.receiver.name + ', ' + i.receiver.phone);
    L.push('Доставка: ' + (c.shipping ? 'сплачено онлайн, ' + uah(c.shipping) : 'платить отримувач'));
  } else {
    const via = { telegram: 'у Telegram ', whatsapp: 'у WhatsApp ', viber: 'у Viber ' };
    L.push('💻 Електронний → надіслати ' + (via[i.via] || 'на пошту ') + i.at);
  }
  L.push('Покупець: ' + [i.buyer.name, i.buyer.phone, i.buyer.email].filter(Boolean).join(', '));
  if (i.comment) L.push(quoted(i.comment));
  if (c.state === 'blocked') L.push('⛔️ Зараз заблоковано — не надсилайте');
  if (c.note) L.push('⚠️ ' + c.note);
  const text = L.join('\n');
  return { text, entities: [{ type: 'code', offset: text.indexOf('Код: ') + 5, length: c.code.length }] };
}

function giftNewsText(n) {
  const num = clip(n.orderNum, 40);
  const c = n.cert;
  const paid = '💳 ОПЛАЧЕНО ' + uah(n.came) + '\nЗамовлення №' + num + (n.invoice ? '\nРахунок ' + clip(n.invoice, 60) : '');
  const over = n.over > 0
    ? '\n⚠️ Карткою прийшло на ' + uah(n.over) + ' більше, ніж треба, — перевірте, чи не заплатили двічі' : '';
  const shut = c && c.state === 'blocked';

  if (n.event === 'refunded') {
    return '↩️ ПОВЕРНЕНО ' + backText(n.back, n.paid) + '\nЗамовлення №' + num + '\nРахунок ' + clip(n.invoice, 60) + giftAfterRefund(n);
  }
  if (n.event === 'covered') {
    return '🎁 СПЛАЧЕНО СЕРТИФІКАТОМ ' + uah(n.off) + '\nЗамовлення №' + num +
      '\nСертифікат ' + n.code + ' · на балансі лишилось ' + uah(n.left);
  }
  if (n.event === 'plain' && n.less > 0) {
    // рахунок був на менше, ніж коштувало замовлення: кошик міг прийти й чужий
    return '⚠️ ' + paid + '\nЗаплатили карткою, із сертифіката ' + n.code + ' нічого не списано. Але з ним замовлення було на ' +
      uah(n.less) + ': звірте суму, перш ніж відправляти' + over;
  }
  if (n.event === 'plain') {
    // сума більша, ніж чекали, — і без пояснення її повернули б як зайву
    return paid + '\nℹ️ Заплатили повну ціну карткою, із сертифіката ' + n.code + ' нічого не списано' + over;
  }
  if (n.event === 'limbo') {
    return '🚨 ПОВЕРНЕННЯ ' + uah(n.amount) + ': банк не відповів, чи воно пройшло\nЗамовлення №' + num +
      '\nСертифікат ' + c.code + (shut ? ' закрито' : '') + '. Перевірте гроші в кабінеті банку й вирішіть, що з ним робити' + giftPaidFor(n);
  }
  if (n.event === 'late') {
    return '🚨 ' + paid + '\nЦей сертифікат на ' + uah(n.nominal) + ' прибрали як неоплачений, а гроші прийшли. Коду немає.' +
      '\nПокупець: ' + [n.buyer.name, n.buyer.phone].filter(Boolean).join(', ') +
      '\nПоверніть гроші в кабінеті банку або домовтесь із покупцем';
  }
  if (isGiftNum(num)) {
    if (n.event === 'active') return giftBornText(c);
    if (n.event === 'short') {
      return paid + (n.took >= n.price
        ? '\n⚠️ Частину вже повернуто, лишилось менше за номінал — код не створено'
        : '\n⚠️ Це менше за вартість сертифіката (' + uah(n.price) + ') — код не створено');
    }
    if (n.event === 'extra') return paid + '\n⚠️ Сертифікат ' + c.code + ' уже був оплачений — перевірте, чи не заплатили двічі';
    if (n.event === 'refused') {
      const part = n.got < c.nominal;
      const dead = n.got <= c.fee + c.shipping; // реєстр такого вже не розблокує
      const rest = part ? 'у магазину лишилось ' + uah(n.got) + ' із ' + uah(n.took) : 'гроші лишились у магазину';
      if (n.human && shut) {
        return '⚠️ Банк ВІДХИЛИВ повернення, код лишається закритим' + (n.note ? ': ' + n.note : '') +
          '\nЗамовлення №' + num + '\nСертифікат ' + c.code + ', ' + rest;
      }
      return '⚠️ Банк ВІДХИЛИВ повернення: ' + rest + '\nЗамовлення №' + num + '\nСертифікат ' + c.code +
        (shut ? ' закрито' : '') + (part ? '. Поверніть решту ще раз' + (shut && !dead ? ' або розблокуйте його' : '')
          : '. Розблокуйте його або поверніть кошти ще раз');
    }
    return '⛔️ Сертифікат ' + c.code + ' заблоковано\nЗамовлення №' + num + '\n' + n.note + giftPaidFor(n);
  }
  if (n.event === 'spent') {
    return paid + '\n🎁 Сертифікат ' + n.code + ': −' + uah(n.off) + ' · на балансі лишилось ' + uah(n.left) + over +
      (n.again ? '\nℹ️ Рахунок оплатили в останню мить — гроші із сертифіката списано знову' : '') +
      (shut ? '\n⚠️ Цей сертифікат заблоковано — перевірте, перш ніж надсилати' : '');
  }
  if (n.event === 'short') {
    return paid + '\n⚠️ Це менше за доплату (' + uah(n.due) + ') — замовлення із сертифікатом ' + n.code + ' сплачено не повністю' +
      (n.state === 'held' ? '\nℹ️ Із сертифіката досі не списано ' + uah(n.off) + ': спишеться, коли прийде решта доплати'
        : n.state === 'back' ? '\nℹ️ Із сертифіката нічого не списано: відкладені ' + uah(n.off) + ' вже вернулись на нього' : '');
  }
  if (n.event === 'extra') {
    return paid + (n.due > 0 ? '\n⚠️ Доплату за цим замовленням уже отримано' : '\n⚠️ Доплати тут не чекали: сертифікат закрив усе') + over;
  }
  if (n.gone) {
    return '🚨 ' + paid + '\nЗамість цього замовлення вже оформлено №' + clip(n.gone, 40) +
      ', із сертифіката ' + n.code + ' тут нічого не списано. Це друга оплата тієї самої покупки: поверніть ' + uah(n.came) +
      ' на картку або домовтесь із покупцем';
  }
  if (n.returned > 0) {
    return '🚨 ' + paid + '\nСписання із сертифіката ' + n.code + ' за цим замовленням скасовано, ' + uah(n.returned) +
      ' повернуто на нього. Перевірте, чи замовлення чинне: якщо ні — поверніть ' + uah(n.came) + ' на картку';
  }
  return '🚨 ' + paid + '\nЦе доплата до сертифіката ' + n.code + ', але ' + uah(n.off || n.due) +
    ' за цим замовленням уже не списані: на балансі ' + uah(n.left) +
    (shut ? ', сертифікат заблоковано' : '') + '. Звʼяжіться з покупцем або поверніть доплату';
}

/* Що цей ізолят уже сказав або саме каже, і кому. Telegram прийняв, а
   позначка «сказано» загубилась чи ще в дорозі — повтор мусить лише
   дописати її, а не сказати вдруге. */
const SAID = new Map();

/** Одному чатові, з другою спробою. Чати незалежні: один мовчить —
 *  другому це не має коштувати повтору. */
async function tellChat(env, id, { text, entities }) {
  const send = () => Promise.race([
    tgSendOne(env.TG_TOKEN, id, text, entities).then((r) => r.ok),
    sleep(5000).then(() => false)
  ]);
  if (await send()) return true;
  await sleep(2000);
  return send();
}

async function giftSay(env, ctx, news) {
  const chats = env.TG_TOKEN ? tgChats(env) : [];
  if (!chats.length) return;
  const ids = [];
  const part = [];
  await Promise.all(news.map(async (n) => {
    if (SAID.size > 500) SAID.clear();
    const at = SAID.get(n.id) || { told: new Set(), job: null };
    SAID.set(n.id, at);
    for (const id of n.told || []) at.told.add(id);
    if (!at.job) {
      const t = giftNewsText(n);
      const say = t.text ? t : { text: t };
      at.job = Promise.all(chats.filter((id) => !at.told.has(id)).map(async (id) => {
        if (await tellChat(env, id, say)) at.told.add(id);
      })).finally(() => { at.job = null; });
    }
    await at.job;
    if (chats.every((id) => at.told.has(id))) ids.push(n.id);
    else if (at.told.size) part.push({ id: n.id, told: [...at.told] });
  }));
  if (ids.length || part.length) await giftLedger(env, ctx, 'sent', { ids, part }, { tries: 3 });
}

/* ---------- Замовлення очима реєстру ---------- */

/** Браузер розповідає про сертифікат, а перевіряє реєстр: числа,
 *  контакт і суми — звідти. Повертає замовлення, яким його можна
 *  показувати, попередження для менеджера й чи слати лист. */
async function giftTruth(env, ctx, d) {
  const num = clip(d.orderNum, 40).trim();
  const buy = isGiftNum(num) || (!!d.giftBuy && typeof d.giftBuy === 'object');
  if (!buy && !(d.gift && typeof d.gift === 'object')) return { d, shop: d, warn: '', mail: true };

  const book = num ? await giftLedger(env, ctx, 'order', { orderNum: num }, { tries: 2 }) : { kind: '' };
  return { ...giftShow(book, buy, d), shop: giftShow(book, buy, { ...d, lang: 'uk' }).d };
}

/** Які замовлення це замінило. Браузер лише підказує, про що спитати:
 *  не звірилось — не кажемо нічого. */
async function giftInstead(env, ctx, d) {
  const by = clip(d.orderNum, 40).trim();
  const nums = (Array.isArray(d.replaces) ? d.replaces : []).slice(-10)
    .map((x) => typeof x === 'string' ? x.trim() : '').filter((x) => NUM_RE.test(x) && !isGiftNum(x));
  if (!by || !nums.length) return [];
  const r = await giftLedger(env, ctx, 'gone', { by, nums });
  return r.ok && Array.isArray(r.nums) ? r.nums : [];
}

function giftShow(book, buy, d) {
  const digits = (v) => clip(v, 60).replace(/\D/g, '');
  const en = d.lang === 'en';
  const bad = book.down
    ? '⚠️ Сертифікат не звірено: реєстр не відповів. Перевірте в адмінці, перш ніж відправляти'
    : '⚠️ Сертифікат НЕ підтверджено — не відправляйте';

  if (buy) {
    if (book.down) {
      /* Слова браузера в лист магазину не беремо, але й мовчати не
         можна: людина щойно оформила купівлю. */
      return {
        d, warn: bad, mail: true,
        say: 'buyCheck',
        letter: {
          lang: d.lang, name: d.name, orderNum: d.orderNum, total: '',
          items: [{ name: en ? 'Gift card' : 'Подарунковий сертифікат', qty: 1, sum: '' }], giftBuy: {}
        }
      };
    }
    if (!book.cert) return { d, warn: bad, mail: false };
    const c = book.cert;
    const i = c.info;
    const bill = giftBill(c, d.lang);
    const via = { telegram: 'Telegram', whatsapp: 'WhatsApp', viber: 'Viber' }[i.via];
    /* Адресу мовою покупця знає лише сайт. Та цей запит публічний, а лист
       іде від магазину: слова беремо в того, хто назвав і пошту, і
       телефон покупця, а не вгадав номер. */
    const hers = clip(d.to, 200).trim().toLowerCase() === i.buyer.email.toLowerCase() && phone9(d.phone) === phone9(i.buyer.phone);
    const got = i.receiver && i.receiver.name + ', ' + i.receiver.phone;
    return {
      warn: c.state === 'waiting' ? '' : c.state === 'active' ? 'ℹ️ Уже оплачено' : bad,
      unpaid: c.state === 'waiting',
      // гроші повернуто, купівлю закрито — дякувати й обіцяти нема чого
      mail: c.state !== 'blocked', why: 'Купівлю сертифіката закрито',
      d: {
        ...d, name: i.buyer.name, phone: i.buyer.phone, to: i.buyer.email, comment: i.comment, note: '',
        items: bill.lines.map((l) => ({ name: l.name, qty: 1, sum: uah(l.price, d.lang) })),
        total: uah(bill.total, d.lang), subtotal: uah(bill.goods, d.lang), discount: '', promoCode: '',
        shipping: c.shipping ? uah(c.shipping, d.lang) : '', gift: null,
        giftBuy: {
          paid: c.state === 'active', nominal: uah(c.nominal, d.lang), kind: c.kind, toName: c.toName,
          toBuyer: hers && d.giftBuy ? clip(d.giftBuy.toBuyer, 300) : '',
          to: c.kind === 'print'
            ? [i.delivery, got && (en ? 'Recipient: ' : 'Отримувач: ') + got].filter(Boolean).join(' · ')
            : (via ? (en ? 'via ' : 'у ') + via : en ? 'by email to' : 'на пошту') + ' ' + i.at,
          shipNote: c.kind === 'online' ? '' : c.shipping ? 'сплачено онлайн, ' + uah(c.shipping) : 'платить отримувач'
        }
      }
    };
  }

  const s = book.spend;
  const off = s ? s.amount - s.returned : 0;
  const tail = phone9(d.phone);
  /* Номер чужого замовлення можна вгадати. Тому сходитись має все:
     скільки списано, скільки доплатити, разом і телефон, з яким
     просили списання. Без телефону — теж ні: сайт шле його завжди. А
     списане руками телефону не має, і нового замовлення за ним не буває. */
  const fits = !!s && s.state !== 'back' && Number(digits(d.gift.off)) === off && Number(digits(d.gift.due)) === s.due &&
    Number(digits(d.total)) === off + s.due && !!s.tail && s.tail === tail;
  if (!fits) return { d: { ...d, gift: null }, warn: s && s.gone ? '⚠️ Замінено на №' + s.gone + ' — не відправляйте' : bad, mail: true, say: book.down ? 'giftCheck' : '' };
  return {
    d: {
      ...d,
      gift: { code: s.code, off: uah(off, d.lang), due: uah(s.due, d.lang), left: book.left > 0 ? uah(book.left, d.lang) : '' }
    },
    /* Гроші ще лише відкладено. Списання прийде окремою новиною, а
       без неї річ відправляти рано. */
    warn: s.state === 'held' && s.due === 0 ? 'ℹ️ Із сертифіката ще не списано — чекайте «СПЛАЧЕНО СЕРТИФІКАТОМ»' : '',
    wait: s.state === 'held' && s.due > 0 ? 'ℹ️ Із сертифіката ще не списано: спишеться разом із доплатою, коли прийде «ОПЛАЧЕНО»' : '',
    mail: true
  };
}

/* ---------- Адмінка ---------- */

async function giftSync(env, ctx, d, list) {
  if (!giftAdmin(env, d)) return null;
  const r = await giftLedger(env, ctx, 'sync', {
    orders: [...paysByNum(list)], ...(Array.isArray(d.given) ? { given: d.given.slice(0, 1000).map((x) => clip(x, 40)) } : {})
  });
  /* Відмови в поверненні з виписки не видно — питаємо про сам
     рахунок. Адмінка цього не чекає: скаже Telegram. */
  if (r.ask) {
    ctx.waitUntil(Promise.all(r.ask.map(async ({ orderNum, invoice }) => {
      const inv = await ownInvoice(env, invoice, { pauses: [0] });
      if (inv && inv !== 'foreign') {
        await giftSettle(env, ctx, orderNum, [{ ...payOf({ ...inv, invoiceId: invoice }), sure: true }], 'sync');
      }
    })));
  }
  return r.certs ? { certs: r.certs, spends: r.spends } : null;
}

async function giftSetNow(env, ctx, d) {
  const op = String(d.op || '');
  if (!['back', 'apply', 'take', 'block', 'unblock', 'price', 'mail', 'handed', 'forget'].includes(op)) return { ok: false, error: 'Невідома дія' };
  const num = clip(d.orderNum, 40).trim();
  if (op === 'price') return giftPrice(env, ctx, { orderNum: num, total: d.total, shipping: d.shipping });
  if (op === 'forget') return giftForget(env, ctx, num);
  if (op === 'mail' || op === 'handed') {
    const r = await giftLedger(env, ctx, op, { orderNum: num, mail: clip(d.mail, 300) }, { tries: 2 });
    return r.down ? { ok: false, reason: 'off', error: GIFT_OFF } : r;
  }
  if (op === 'take') {
    const r = await giftLedger(env, ctx, 'take', { orderNum: num, admin: true }, { tries: 2 });
    if (r.down) return r;
    return r.ok ? { ok: true, cert: r.cert, spend: r.spend }
      : { ok: false, reason: r.reason, left: r.left, error: r.error, ...(r.gone ? { gone: true } : {}) };
  }
  const ask = {
    orderNum: num, amount: d.amount, returned: d.returned, code: clip(d.code, 60), want: d.want, total: d.total,
    shipping: d.shipping == null ? undefined : d.shipping, note: clip(d.note, 400)
  };

  /* Списати за замовленням, у якого відкрита сторінка оплати, —
     отримати повну ціну ще й карткою. Тож спершу гасимо рахунок, а
     перед тим — чи є взагалі що списувати. Уже оплачений не заважає,
     якщо менеджер ці гроші бачив (card): додали товар, і різницю
     беруть із сертифіката. */
  const prev = clip(d.previousInvoiceId, 60);
  if (op === 'apply' && prev) {
    const book = await giftLedger(env, ctx, 'order', { orderNum: num }, { tries: 2 });
    if (book.down) return book;
    if (!book.spend || book.spend.state === 'back') {
      const may = await giftApply(env, ctx, { ...ask, dry: true });
      if (!may.ok) return may.down ? may : giftNoApply(may);
      const state = await killInvoice(env, prev);
      if (state === 'hold' || state === 'processing') {
        return { ok: false, error: 'Покупець саме оплачує це замовлення. Зачекайте хвилину' };
      }
      if (state === 'success') {
        const inv = await ownInvoice(env, prev, { pauses: [0, 500] });
        if (!inv || inv === 'foreign') return { ok: false, error: BANK_SILENT };
        const pay = payOf({ ...inv, invoiceId: prev });
        if (pay.paid - pay.back > Math.max(0, Number(d.card) || 0) * 100) {
          return { ok: false, error: 'Замовлення щойно оплатили карткою — оновіть сторінку' };
        }
        if (String(inv.reference || '') === num) ask.list = [{ ...pay, sure: true }];
      } else if (state) return { ok: false, error: BANK_SILENT };
      ask.dead = prev;
    }
  }

  const run = () => (op === 'apply' ? giftApply(env, ctx, ask) : giftLedger(env, ctx, op, ask));
  let r = await run();
  for (let i = 0; i < 3 && r.reason === 'busy'; i++) {
    /* Рахунок на доплату ще живий: гасимо, інакше її внесуть за
       сертифікат, з якого вже нічого не списано. */
    const state = await killInvoice(env, r.invoice);
    if (PAYING.includes(state)) {
      return { ok: false, error: 'Покупець саме оплачує це замовлення. Зачекайте хвилину' };
    }
    if (state === '?') return { ok: false, error: BANK_SILENT };
    ask.dead = r.invoice;
    r = await run();
  }
  if (r.down) return r;
  return r.ok
    ? { ok: true, cert: r.cert, ...(r.spend ? { spend: r.spend } : {}) }
    : { ...giftNoApply(r), ...(r.reason === 'stale' && op === 'back' ? { reason: 'stale' } : {}) };
}

/** Менеджер зберіг змінене замовлення: доплата йде за новою сумою.
 *  Рахунок на стару спершу гасимо — інакше заплатять її. */
async function giftPrice(env, ctx, ask) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  for (let i = 0; i < 3; i++) {
    const r = await giftLedger(env, ctx, 'price', ask, { tries: 2 });
    if (r.down) return fail('off', GIFT_OFF);
    if (r.ok) return { ok: true, changed: r.changed, ...(r.spend ? { spend: r.spend } : {}) };
    if (r.reason !== 'busy') return fail(r.reason, r.error);
    const state = await killInvoice(env, r.invoice);
    if (PAYING.includes(state)) break;
    if (state) return fail('bank', BANK_SILENT);
    ask.dead = r.invoice;
  }
  return fail('paying', 'Покупець саме платить за старою сумою. Зачекайте хвилину й збережіть ще раз');
}

/** Прибрати неоплачену купівлю. Спершу гасимо рахунок, тоді дивимось у
 *  виписку — за номером могли заплатити й рахунком, про який реєстр не
 *  знає, — і лише тоді видаляємо. Банк мовчить — не видаляємо нічого.
 *  Вдалось — отже, рядка вже немає; повторювати безпечно. */
async function giftForget(env, ctx, num) {
  const fail = (reason, error, cert) => ({ ok: false, reason, error, ...(cert ? { cert } : {}) });
  const ask = { orderNum: num };
  for (let i = 0; i < 6; i++) {
    const r = await giftLedger(env, ctx, 'forget', ask, { tries: 2 });
    if (r.down) return fail('off', GIFT_OFF);
    if (r.ok) return { ok: true, changed: r.changed };
    if (r.reason === 'look') {
      // стільки ж неоплачене й лежить (IDLE_DAYS у gifts.js)
      const seen = await monoStatement(env, 60);
      if (!seen.ok) return fail('bank', 'Банк не відповів, чи платили за цей сертифікат. Спробуйте за хвилину');
      ask.sure = true;
      ask.seen = paysByNum(seen.list).get(num) || [];
      continue;
    }
    if (r.reason !== 'busy') return fail(r.reason, r.error, r.cert);
    const state = await killInvoice(env, r.invoice);
    if (state === 'success') {
      /* Заплатили, а вебхук не дійшов: код має народитись, а не чекати
         на наступну звірку. */
      const inv = await ownInvoice(env, r.invoice, { pauses: [0, 500] });
      const pay = inv && inv !== 'foreign' ? payOf({ ...inv, invoiceId: r.invoice }) : null;
      if (!pay || !pay.paid || String(inv.reference || '') !== num) return fail('bank', BANK_SILENT);
      await giftSettle(env, ctx, num, [{ ...pay, sure: true }], 'admin');
      continue;
    }
    if (PAYING.includes(state)) return fail('paying', 'Покупець саме оплачує цей сертифікат. Зачекайте хвилину');
    if (state) return fail('bank', 'Банк не відповів, що з рахунком за цей сертифікат. Спробуйте за хвилину');
    ask.dead = r.invoice;
  }
  return fail('stale', TRY_AGAIN);
}

/** Списати руками. Решту грошей можуть тримати покинуті замовлення —
 *  звільняємо їх так само, як на сайті. */
async function giftApply(env, ctx, ask) {
  const free = giftFreer(env, ctx, new Map());
  let r;
  for (let i = 0; i < FREE_ROUNDS; i++) {
    r = await giftLedger(env, ctx, 'apply', ask);
    if (r.reason !== 'less' || !(await free(r.others))) break;
  }
  return r;
}

const giftNoApply = (r) => ({
  ok: false, ...(r.reason === 'less' ? { reason: 'less', left: r.left, holder: r.holder } : {}),
  ...(r.reason === 'refunded' ? { reason: 'refunded' } : {}),
  error: r.reason === 'busy' ? TRY_AGAIN : r.error
});

const routes = {
  async answer(request, env, ctx, stay) {
    /* Сайт і адмінка живуть на різних доменах, тож дозволених
       origin кілька. Браузер приймає в заголовку рівно один —
       віддаємо той, з якого прийшов запит, якщо він у списку. */
    const allowed = String(env.ALLOW_ORIGIN || 'https://reyter.men,https://admin.reyter.men')
      .split(/[,;\s]+/)
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const origin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST') {
      return reply({ ok: false, error: 'Method not allowed' }, 405, cors);
    }

    /* Вебхук банку. Ловимо його ДО розбору JSON: підпис
       перевіряється по сирому тілу, і будь-яка переробка тексту
       його зламала б. */
    if (new URL(request.url).pathname.replace(/\/+$/, '').endsWith('/mono')) {
      const body = await request.text();
      if (body.length > BODY_MAX || !(await signedByMono(env, body, request.headers.get('X-Sign')))) {
        // не банк — і пояснювати чужому, що саме не так, ні до чого
        return new Response('no', { status: 403 });
      }
      let w = {};
      try {
        w = JSON.parse(body);
      } catch (e) {
        return new Response('bad', { status: 400 });
      }

      /* Пишемо в Telegram лише про гроші, які справді дійшли.
         Статус замовлення вебхук не міняє навмисно: підтвердження
         списує товар зі складу, і ця логіка має жити в одному
         місці — в адмінці, а не в двох.

         Telegram і CAPI не тримають відповідь банку відкритою:
         Cloudflare дочекається їх через waitUntil уже після «ok». */
      if (w && (w.status === 'success' || w.status === 'reversed')) {
        /* А от сертифікат — тримає: код мусить народитись до «ok»,
           інакше збій тут уже ніхто не повторить. Чи він там може
           бути, каже сам номер, — тож звичайна оплата реєстру
           сертифікатів не чекає ні миті. */
        const ref = String(w.reference || '');
        const credit = mayGift(ref)
          ? giftCredit(env, ctx, w, { pauses: [0, 500], ms: 2500, ledger: { tries: isGiftNum(ref) ? 2 : 1 } })
          : undefined;
        /* waitUntil — ДО першого await: банк може кинути слухавку, а
           новина про гроші має дійти однаково. */
        ctx.waitUntil(moneyNews(env, ctx, w, credit).catch((e) => {
          console.error('mono_webhook_background_failed', {
            message: clip(e && e.message ? e.message : String(e || ''), 180)
          });
        }));
        /* Купівлю сертифіката не звірено або не записано — кажемо
           банкові «не прийняв», і він повторить за хвилину й за
           десять. Для решти замовлень реєстр не вирішальний: гроші
           там видно й без нього. */
        const first = credit && await credit.catch(() => null);
        if (isGiftNum(ref) && (!first || first.gift.unsure || first.gift.down)) {
          return new Response('retry', { status: 500 });
        }
      }
      // банк чекає лише «прийняв»
      return new Response('ok');
    }

    let d;
    const raw = await request.text();
    try {
      d = JSON.parse(raw);
    } catch (e) {
      d = null;
    }
    if (!d || typeof d !== 'object') return reply({ ok: false, error: 'Bad JSON' }, 400, cors);
    /* Великими бувають лише листи розсилки з переліком адрес. Решті
       мегабайти ні до чого, а реєстр один на всіх. */
    if (raw.length > BODY_MAX && !(String(d.type).startsWith('mk-') && (!env.ADMIN_KEY || d.key === env.ADMIN_KEY))) {
      return reply({ ok: false, error: 'Запит завеликий' }, 413, cors);
    }

    const type = String(d.type || 'order');
    if (/^(pay|gift)-/.test(type)) stay();

    /* --- Службові запити з адмінки --- */

    if (type === 'status' || type === 'tg-detect' || type === 'tg-test') {
      // ADMIN_KEY необовʼязковий, але якщо заданий — без нього
      // ці запити недоступні навіть тому, хто знає адресу воркера
      if (env.ADMIN_KEY && d.key !== env.ADMIN_KEY) {
        return reply({ ok: false, error: 'Невірний ключ адміністратора (ADMIN_KEY)' }, 403, cors);
      }

      if (type === 'status') {
        return reply({
          ok: true,
          resend: !!env.RESEND_KEY,
          mailFrom: env.MAIL_FROM || '',
          bcc: env.MAIL_BCC || '',
          telegram: !!env.TG_TOKEN,
          chats: tgChats(env).length,
          adminKey: !!env.ADMIN_KEY
        }, 200, cors);
      }

      if (type === 'tg-detect') {
        const res = await tgDetect(env);
        return reply(res, res.ok ? 200 : 400, cors);
      }

      const res = await tgSend(env, '✅ Тест: сповіщення REYTER надходять сюди. Все налаштовано правильно!');
      return reply(res, res.ok ? 200 : 400, cors);
    }

    /* --- «Знову в наявності» для підписки --- */

    if (type === 'stock') {
      const to = String(d.to || '').trim();
      if (!EMAIL_RE.test(to)) {
        return reply({ ok: false, error: 'Некоректний email отримувача' }, 400, cors);
      }
      if (!d.product) {
        return reply({ ok: false, error: 'Не вказано товар' }, 400, cors);
      }
      const subject = d.lang === 'en'
        ? 'Back in stock — ' + clip(d.product, 80) + ' | REYTER'
        : 'Знову в наявності — ' + clip(d.product, 80) + ' | REYTER';
      const res = await sendMail(env, to, subject, stockHTML(d));
      return reply(res, res.ok ? 200 : 502, cors);
    }

    /* --- Нова Пошта: кабінет договору ---
       Ключ від кабінету дає право створювати накладні й списувати
       гроші з рахунку, тому в браузер він не потрапляє: адмінка
       просить воркер, а ключ лежить тут, поруч із рештою секретів.

       Дозволені лише ті методи, які потрібні для накладної.
       Інакше проксі перетворилося б на відкриті двері в кабінет
       для будь-кого, хто знає адресу воркера. */

    if (type === 'np') {
      if (env.ADMIN_KEY && d.key !== env.ADMIN_KEY) {
        return reply({ ok: false, error: 'Невірний ключ адміністратора (ADMIN_KEY)' }, 403, cors);
      }
      if (!env.NP_KEY) {
        return reply({
          ok: false,
          error: 'у воркері не задано NP_KEY — ключ кабінету Нової Пошти (Settings → Variables and Secrets → Add → Secret → потім Deploy)'
        }, 400, cors);
      }

      const ДОЗВОЛЕНО = {
        Counterparty: ['getCounterparties', 'getCounterpartyContactPersons', 'getCounterpartyAddresses'],
        InternetDocument: ['save', 'delete', 'getDocumentPrice', 'getDocumentDeliveryDate', 'printDocument'],
        Address: ['getCities', 'getWarehouses', 'searchSettlements', 'searchSettlementStreets'],
        AddressGeneral: ['getWarehouses'],
        Common: ['getTypesOfPayers', 'getPaymentForms', 'getCargoTypes', 'getServiceTypes', 'getBackwardDeliveryCargoTypes']
      };
      const model = String(d.model || '');
      const method = String(d.method || '');
      if (!(ДОЗВОЛЕНО[model] || []).includes(method)) {
        return reply({ ok: false, error: 'Метод не дозволено: ' + model + '.' + method }, 403, cors);
      }

      try {
        const res = await fetch('https://api.novaposhta.ua/v2.0/json/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            apiKey: env.NP_KEY,
            modelName: model,
            calledMethod: method,
            methodProperties: d.props && typeof d.props === 'object' ? d.props : {}
          })
        });
        const data = await res.json().catch(() => ({}));
        return reply({
          ok: !!data.success,
          data: data.data || [],
          error: (data.errors || []).join('; ') || (data.warnings || []).join('; ') || ''
        }, 200, cors);
      } catch (e) {
        return reply({ ok: false, error: 'немає звʼязку з Новою Поштою' }, 502, cors);
      }
    }

    /* --- Номер накладної покупцю --- */

    /* Ці листи шле лише адмінка. Без ключа будь-хто надіслав би від
       імені магазину вигаданий промокод. */
    if ((type === 'ttn' || type === 'promo') && env.ADMIN_KEY && d.key !== env.ADMIN_KEY) {
      // адмінка, старша за цей воркер, ключа тут не слала — сам він вписаний правильно
      return reply({
        ok: false,
        error: d.key === undefined ? 'Адмінку відкрито до оновлення сайту: перезавантажте сторінку й надішліть ще раз'
          : 'Невірний ключ адміністратора (ADMIN_KEY)'
      }, 403, cors);
    }

    if (type === 'ttn') {
      const to = String(d.to || '').trim();
      if (!EMAIL_RE.test(to)) {
        return reply({ ok: false, error: 'Некоректний email отримувача' }, 400, cors);
      }
      if (!String(d.ttn || '').trim()) {
        return reply({ ok: false, error: 'Не вказано номер накладної' }, 400, cors);
      }
      const subject = d.lang === 'en'
        ? 'Your parcel is on its way — ' + clip(String(d.ttn), 40) + ' | REYTER'
        : 'Посилка вирушила — ' + clip(String(d.ttn), 40) + ' | REYTER';
      const res = await sendMail(env, to, subject, ttnHTML(d));
      return reply(res, res.ok ? 200 : 502, cors);
    }

    /* --- Лист із персональним промокодом --- */

    if (type === 'promo') {
      const to = String(d.to || '').trim();
      if (!EMAIL_RE.test(to)) {
        return reply({ ok: false, error: 'Некоректний email отримувача' }, 400, cors);
      }
      if (!d.code) {
        return reply({ ok: false, error: 'Не вказано промокод' }, 400, cors);
      }
      const subject = d.lang === 'en'
        ? 'Your personal promo code — REYTER'
        : 'Ваш персональний промокод — REYTER';
      const res = await sendMail(env, to, subject, promoHTML(d));
      return reply(res, res.ok ? 200 : 502, cors);
    }


    /* --- Маркетингові розсилки ---
       Тільки з адмінки: ключ Resend дає право писати всій базі
       покупців, і відкривати цей шлях назовні не можна ні на
       мить. */

    if (
      type === 'mk-segments' || type === 'mk-sync' || type === 'mk-send' ||
      type === 'mk-sent' || type === 'mk-preview' || type === 'mk-plan' ||
      type === 'mk-plans' || type === 'mk-plan-edit' || type === 'mk-plan-cancel'
    ) {
      if (env.ADMIN_KEY && d.key !== env.ADMIN_KEY) {
        return reply({ ok: false, error: 'Невірний ключ адміністратора (ADMIN_KEY)' }, 403, cors);
      }
      if (!env.RESEND_KEY) {
        return reply({
          ok: false,
          error: 'у воркері не задано RESEND_KEY (Settings → Variables and Secrets → Add → Secret → потім Deploy)'
        }, 400, cors);
      }

      /* Зразок листа — той самий, що піде покупцеві.
         Збирає його ЦЕЙ ЖЕ код: другого шаблону в адмінці немає
         навмисно. Два шаблони розійшлись би тихо, і зразок почав
         би показувати не те, що надходить людям, — а помітили б
         це вже з надісланого листа.

         Підстановки Resend замінюємо на приклад: покупець бачить
         своє імʼя, а не {{{contact.first_name}}}. Посилання на
         відписку лишається на місці, але веде в нікуди — це ж
         лише зразок. */
      if (type === 'mk-preview') {
        const html = broadcastHTML(d)
          .replace(/\{\{\{contact\.first_name\|([^}]*)\}\}\}/g, (m, fallback) =>
            esc(clip(d.sample, 60) || fallback))
          .replace(/\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}/g, '#');
        return reply({ ok: true, html }, 200, cors);
      }

      /* Які групи вже заведені в Resend. Безкоштовний тариф дає
         три — тому створювати нову на кожну розсилку не можна, і
         адмінка мусить бачити наявні. */
      if (type === 'mk-segments') {
        const r = await resendCall(env, '/segments', { method: 'GET' });
        if (!r.ok) {
          return reply({ ok: false, error: (r.data && r.data.message) || 'Resend не віддав групи' }, 200, cors);
        }
        const list = (r.data && (r.data.data || r.data.segments)) || [];
        return reply({
          ok: true,
          segments: list.slice(0, 20).map((x) => ({ id: x.id, name: x.name || '' }))
        }, 200, cors);
      }

      /* Зібрати групу: створити її за потреби й записати людей. */
      if (type === 'mk-sync') {
        const people = Array.isArray(d.people) ? d.people : [];
        if (!people.length) return reply({ ok: false, error: 'Нема кого додавати' }, 400, cors);

        let segmentId = clip(d.segmentId, 60);
        if (!segmentId) {
          const name = clip(d.name, 60) || 'REYTER';
          const made = await resendCall(env, '/segments', {
            method: 'POST',
            body: JSON.stringify({ name })
          });
          if (!made.ok || !made.data.id) {
            return reply({
              ok: false,
              error: (made.data && made.data.message) ||
                'Не вдалося створити групу. На безкоштовному тарифі їх лише три — приберіть зайву в кабінеті Resend.'
            }, 200, cors);
          }
          segmentId = made.data.id;
        }

        const done = await syncContacts(env, segmentId, people);
        return reply({
          ok: done.added > 0,
          segmentId,
          added: done.added,
          failed: done.failed,
          skipped: Math.max(0, people.length - CONTACTS_MAX),
          error: done.errors.join('; ')
        }, 200, cors);
      }

      /* Уже надіслані розсилки — щоб було видно, що і коли пішло. */
      if (type === 'mk-sent') {
        const r = await resendCall(env, '/broadcasts', { method: 'GET' });
        if (!r.ok) {
          return reply({ ok: false, error: (r.data && r.data.message) || 'Resend не віддав розсилки' }, 200, cors);
        }
        const list = (r.data && (r.data.data || r.data.broadcasts)) || [];
        return reply({
          ok: true,
          sent: list.slice(0, 30).map((x) => ({
            id: x.id,
            name: x.name || '',
            status: x.status || '',
            at: x.sent_at || x.scheduled_at || x.created_at || ''
          }))
        }, 200, cors);
      }

      /* --- Заплановані розсилки (див. «ЗАПЛАНОВАНІ РОЗСИЛКИ» вище) --- */
      if (
        type === 'mk-plan' || type === 'mk-plans' ||
        type === 'mk-plan-edit' || type === 'mk-plan-cancel'
      ) {
        if (!env.CAPI_PENDING) {
          return reply({
            ok: false,
            error: 'у воркері немає сховища KV (CAPI_PENDING) — без нього заплановану розсилку не буде як змінити чи скасувати'
          }, 400, cors);
        }
        const now = Date.now();

        if (type === 'mk-plans') {
          return reply({ ok: true, plans: await planList(env) }, 200, cors);
        }

        /* Скасувати. DELETE прибирає й розклад, і саму чернетку:
           у кабінеті Resend не лишається «мертвих» розсилок. */
        if (type === 'mk-plan-cancel') {
          const id = clip(d.id, 60);
          const rec = id ? await planGet(env, id) : null;
          if (!rec) return reply({ ok: false, error: 'Такої запланованої розсилки вже немає' }, 200, cors);

          const del = await resendCall(env, '/broadcasts/' + encodeURIComponent(id), { method: 'DELETE' });
          if (del.ok) {
            await planForget(env, rec);
            return reply({ ok: true, id }, 200, cors);
          }
          /* Не видалилась — значить, уже не scheduled. Дивимось,
             що з нею, і кажемо людині правду. */
          const got = await resendCall(env, '/broadcasts/' + encodeURIComponent(id), { method: 'GET' });
          const status = got.ok ? String((got.data && got.data.status) || '') : '';
          if (status === 'queued') {
            const stop = await resendCall(env, '/broadcasts/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
            if (stop.ok) {
              await planForget(env, rec);
              return reply({
                ok: true,
                id,
                partial: true,
                error: 'Розсилка вже відправлялась: тим, кому лист пішов, він лишиться, решті — не піде'
              }, 200, cors);
            }
          }
          if (status === 'sent') {
            await planForget(env, rec);
            return reply({ ok: false, error: 'Пізно: розсилку вже надіслано' }, 200, cors);
          }
          return reply({
            ok: false,
            error: 'Resend не скасував розсилку (' + resendWhy(del, 'без пояснень') + '). Вона лишається запланованою.'
          }, 200, cors);
        }

        const people = Array.isArray(d.people) ? d.people : [];
        const bad = planCheck(d, people);
        if (bad) return reply({ ok: false, error: bad }, 400, cors);
        const when = planTime(d.at, now);
        if (when.error) return reply({ ok: false, error: when.error }, 400, cors);

        const subject = clip(d.subject, 180).trim();
        const html = broadcastHTML(d);
        const from = env.MAIL_FROM || 'REYTER <onboarding@resend.dev>';

        /* Створити: своя група → люди в неї → розсилка з розкладом
           → запис. Якщо не вдалось на будь-якому кроці, група
           прибирається: висіти й займати одне з трьох місць їй ні
           до чого. */
        if (type === 'mk-plan') {
          /* Спершу прибрати ті, що вже пішли: їхні групи могли
             займати місця, потрібні саме зараз. */
          await planList(env);

          const seg = await resendCall(env, '/segments', {
            method: 'POST',
            body: JSON.stringify({ name: PLAN_SEGMENT + ' · ' + when.iso.slice(0, 16).replace('T', ' ') })
          });
          if (!seg.ok || !seg.data || !seg.data.id) {
            return reply({
              ok: false,
              error: 'Не вдалося завести окрему групу для цієї розсилки (' + resendWhy(seg, 'без пояснень') + '). ' +
                'На безкоштовному тарифі Resend груп лише три, і кожна запланована розсилка займає свою, поки не піде. ' +
                'Скасуйте одну із запланованих або дочекайтесь її відправлення.'
            }, 200, cors);
          }
          const segmentId = seg.data.id;

          const put = await syncContacts(env, segmentId, people);
          if (!put.added) {
            await resendCall(env, '/segments/' + encodeURIComponent(segmentId), { method: 'DELETE' });
            return reply({ ok: false, error: put.errors.join('; ') || 'Не вдалося записати жодного отримувача' }, 200, cors);
          }

          const body = {
            segment_id: segmentId,
            from,
            subject,
            html,
            name: clip(d.name, 60) || subject,
            send: true,
            scheduled_at: when.iso
          };
          if (env.MAIL_BCC) body.reply_to = env.MAIL_BCC;
          const made = await resendCall(env, '/broadcasts', { method: 'POST', body: JSON.stringify(body) });
          if (!made.ok || !made.data || !made.data.id) {
            await resendCall(env, '/segments/' + encodeURIComponent(segmentId), { method: 'DELETE' });
            return reply({ ok: false, error: resendWhy(made, 'Resend не прийняв розсилку') }, 200, cors);
          }

          const rec = {
            id: made.data.id,
            segmentId,
            at: when.iso,
            count: put.added,
            letter: planLetter(d),
            ...planWho(d),
            made: new Date(now).toISOString()
          };
          /* Розсилка вже стоїть у розкладі Resend і піде в будь-якому
             разі. Якщо запис не ліг — кажемо, що змінювати її
             доведеться в кабінеті Resend, а не мовчимо. */
          let saved = true;
          try { await planPut(env, rec); } catch (e) { saved = false; }
          return reply({
            ok: true,
            id: rec.id,
            at: rec.at,
            added: put.added,
            failed: put.failed,
            saved,
            ...(saved ? {} : { error: 'Розсилку заплановано, але адмінка її не запамʼятала — змінити чи скасувати її можна буде лише в кабінеті Resend' })
          }, 200, cors);
        }

        /* Змінити. Resend не дає перенести час у розсилки, що
           вже в розкладі, тому порядок такий: зняти з розкладу →
           переписати групу й лист → поставити в розклад знову.
           Це ТА САМА розсилка (той самий id), тож двох листів
           замість одного не буде ніколи. А якщо щось зламалось
           посередині, розсилка лишається знятою — і людина
           дізнається про це тієї ж миті, а в списку вона стоїть
           як «не піде». */
        if (type === 'mk-plan-edit') {
          const id = clip(d.id, 60);
          const rec = id ? await planGet(env, id) : null;
          if (!rec) return reply({ ok: false, error: 'Такої запланованої розсилки вже немає' }, 200, cors);

          const got = await resendCall(env, '/broadcasts/' + encodeURIComponent(id), { method: 'GET' });
          const status = got.ok ? String((got.data && got.data.status) || '') : '';
          if (status !== 'scheduled' && status !== 'draft') {
            return reply({
              ok: false,
              error: status === 'sent' || status === 'queued'
                ? 'Пізно: розсилка вже відправляється або надіслана'
                : 'Resend не відповів, що з розсилкою (' + resendWhy(got, 'немає звʼязку') + '). Нічого не змінено.'
            }, 200, cors);
          }
          if (status === 'scheduled' && Date.parse(rec.at) < now + PLAN_FREEZE_MS) {
            return reply({
              ok: false,
              error: 'До відправлення менше двох хвилин — змінити вже не встигнемо. Скасувати ще можна.'
            }, 200, cors);
          }

          if (status === 'scheduled') {
            const stop = await resendCall(env, '/broadcasts/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
            if (!stop.ok) {
              return reply({
                ok: false,
                error: 'Resend не зняв розсилку з розкладу (' + resendWhy(stop, 'без пояснень') + '). Нічого не змінено — піде як була.'
              }, 200, cors);
            }
          }
          /* З цієї миті розсилка НЕ піде, доки її знову не
             поставлено в розклад. Записуємо це одразу: якщо далі
             щось зламається, список має показати правду. */
          rec.paused = true;
          await planPut(env, rec).catch(() => {});

          const paused = (why) => reply({
            ok: false,
            paused: true,
            error: 'Розсилку знято з розкладу, і зараз вона НЕ піде: ' + why +
              '. Спробуйте зберегти ще раз або скасуйте її.'
          }, 200, cors);

          /* Група своя, тож зводимо її до нового добору спокійно:
             жодна інша розсилка на неї не посилається. */
          await alignSegment(env, rec.segmentId, people);
          const put = await syncContacts(env, rec.segmentId, people);
          if (!put.added) return paused(put.errors.join('; ') || 'не вдалося записати жодного отримувача');

          const patch = { segment_id: rec.segmentId, from, subject, html, name: clip(d.name, 60) || subject };
          if (env.MAIL_BCC) patch.reply_to = env.MAIL_BCC;
          const upd = await resendCall(env, '/broadcasts/' + encodeURIComponent(id), {
            method: 'PATCH',
            body: JSON.stringify(patch)
          });
          if (!upd.ok) return paused('Resend не прийняв новий лист (' + resendWhy(upd, 'без пояснень') + ')');

          const go = await resendCall(env, '/broadcasts/' + encodeURIComponent(id) + '/send', {
            method: 'POST',
            body: JSON.stringify({ scheduled_at: when.iso })
          });
          if (!go.ok) return paused('Resend не поставив її в розклад (' + resendWhy(go, 'без пояснень') + ')');

          const next = {
            ...rec,
            at: when.iso,
            count: put.added,
            letter: planLetter(d),
            ...planWho(d),
            paused: false
          };
          await planPut(env, next).catch(() => {});
          return reply({ ok: true, id, at: next.at, added: put.added, failed: put.failed }, 200, cors);
        }
      }

      /* Надіслати. Один запит робить УСЕ: заводить групу, зводить
         її рівно до тих, кому пишемо, і відправляє лист.

         Спершу це були три кроки в адмінці — «зібрати групу»,
         обрати її зі списку, потім надіслати. Кроки існували не
         для людини, а тому, що так влаштований Resend: спершу
         сегмент, потім контакти, потім розсилка. Показувати чуже
         внутрішнє влаштування як роботу для власника — помилка.
         Тепер він каже кому й що, а решта не його клопіт. */
      const subject = clip(d.subject, 180).trim();
      const people = Array.isArray(d.people) ? d.people : [];
      if (!people.length) return reply({ ok: false, error: 'Нема кому писати' }, 400, cors);
      if (people.length > CONTACTS_MAX) {
        return reply({
          ok: false,
          error: 'Отримувачів ' + people.length + ', а безкоштовний тариф вміщає ' + CONTACTS_MAX +
            '. Resend відмовив би всій розсилці, а не зайвим.'
        }, 400, cors);
      }
      if (!subject) return reply({ ok: false, error: 'Порожня тема листа' }, 400, cors);
      if (!String(d.text || '').trim()) return reply({ ok: false, error: 'Порожній текст листа' }, 400, cors);
      /* «Пізніше» через спільну групу йти не може: до відправлення
         її встигне переписати наступна розсилка, і лист піде не
         тим людям. Для цього є mk-plan зі своєю групою. */
      if (d.at) {
        return reply({ ok: false, error: 'Розсилку на пізніше плануйте окремо — у неї має бути своя група' }, 400, cors);
      }

      /* Група одна на всі розсилки, і щоразу вона зводиться до
         поточного добору.

         Груп на безкоштовному тарифі рівно три, і вони можуть
         бути ЗАЙНЯТІ ще до нас: у новому обліковому записі вже
         лежить «General». Тому спершу шукаємо свою, потім
         General, потім будь-яку — і лише коли не знайшли жодної,
         пробуємо створити.

         Брати чужу не страшно: сегмент — це внутрішній ярлик,
         покупець його не бачить, а перед кожним надсиланням ми
         однаково зводимо його рівно до потрібних людей. Куди
         гірше було б відмовити в розсилці через те, що в чужому
         сервісі скінчились ярлики. */
      let segmentId = clip(d.segmentId, 60);
      let segmentName = '';
      if (!segmentId) {
        const have = await resendCall(env, '/segments', { method: 'GET' });
        /* Групи запланованих розсилок не беремо ніколи: звести
           таку до іншого добору означало б змінити, кому піде
           вже запланований лист. */
        const rows = ((have.ok && have.data && (have.data.data || have.data.segments)) || [])
          .filter((x) => !String(x.name || '').startsWith(PLAN_SEGMENT));
        const pick =
          rows.find((x) => String(x.name || '') === SEGMENT_NAME) ||
          rows.find((x) => String(x.name || '').toLowerCase() === 'general') ||
          rows[0];
        if (pick) {
          segmentId = pick.id;
          segmentName = String(pick.name || '');
        }
      }
      if (!segmentId) {
        const made = await resendCall(env, '/segments', {
          method: 'POST',
          body: JSON.stringify({ name: SEGMENT_NAME })
        });
        if (!made.ok || !made.data.id) {
          return reply({
            ok: false,
            error: (made.data && made.data.message) ||
              'У Resend немає вільної групи, і створити нову не вдалося. Якщо всі три зайняті запланованими розсилками — ' +
              'скасуйте одну або дочекайтесь її відправлення; інакше заведіть групу в кабінеті — Segments → New.'
          }, 200, cors);
        }
        segmentId = made.data.id;
        segmentName = SEGMENT_NAME;
      }

      /* Спершу прибрати зайвих, потім додати потрібних. Саме в
         такому порядку: інакше в проміжку між двома діями
         сегмент містив би і тих, і тих, а розсилка, надіслана
         паралельно, пішла б не тим. */
      await alignSegment(env, segmentId, people);
      const put = await syncContacts(env, segmentId, people);
      if (!put.added) {
        return reply({
          ok: false,
          error: put.errors.join('; ') || 'Не вдалося записати жодного отримувача'
        }, 200, cors);
      }

      const html = broadcastHTML(d);
      /* Запобіжник, а не формальність: Resend приймає розсилку і
         без посилання на відписку, мовчки. Лист без нього — це
         скарга на спам, а за кількох скарг псується доставність
         УСІХ листів магазину, зокрема й тих, що про замовлення. */
      if (!html.includes('{{{RESEND_UNSUBSCRIBE_URL}}}')) {
        return reply({ ok: false, error: 'У листі немає посилання на відписку — надсилати не можна' }, 400, cors);
      }

      const body = {
        segment_id: segmentId,
        from: env.MAIL_FROM || 'REYTER <onboarding@resend.dev>',
        subject,
        html,
        name: clip(d.name, 60) || subject,
        send: true
      };
      if (env.MAIL_BCC) body.reply_to = env.MAIL_BCC;

      const made = await resendCall(env, '/broadcasts', { method: 'POST', body: JSON.stringify(body) });
      if (!made.ok || !made.data.id) {
        const why = (made.data && made.data.message) || '';
        return reply({
          ok: false,
          error: /quota/i.test(why)
            ? 'У базі більше за тисячу контактів — безкоштовний тариф не дає надіслати. Приберіть зайвих у кабінеті Resend або перейдіть на платний.'
            : why || 'Resend не прийняв розсилку'
        }, 200, cors);
      }

      return reply({
        ok: true,
        id: made.data.id,
        segmentId,
        segmentName,
        added: put.added,
        failed: put.failed
      }, 200, cors);
    }

    /* --- Подарунковий сертифікат --- */

    if (type === 'gift-create') {
      const res = await giftBuyNow(env, ctx, request, d);
      return reply(res, 200, cors);
    }

    if (type === 'gift-mine' || type === 'gift-keep') {
      const res = await (type === 'gift-mine' ? giftMine : giftKeep)(env, ctx, request, d);
      return reply(res, res.reason === 'often' ? 429 : 200, cors);
    }

    if (type === 'gift-check') {
      if (giftStopped(env)) return reply({ ok: false, reason: 'off', error: GIFT_STOPPED }, 200, cors);
      const r = await giftLedger(env, ctx, 'look', { code: clip(d.code, 60) }, { tries: 2 });
      /* Лічимо й спиняємо лише промахи: за адресою мобільного оператора
         сидять сотні людей, і справжній код має відповідати завжди. */
      if (['shape', 'missing'].includes(r.reason) && tooMany('check', request)) {
        return reply({ ok: false, error: 'Забагато спроб. Зачекайте хвилину.' }, 429, cors);
      }
      if (r.down) return reply({ ok: false, error: GIFT_OFF }, 200, cors);
      return reply(r.ok
        ? { ok: true, valid: true, code: r.code, nominal: r.nominal, left: r.left + r.held }
        : { ok: true, valid: false, reason: r.reason, error: r.error }, 200, cors);
    }

    /* Замовлення записане — списуємо відкладене. Знає номер і код —
       той, хто оформлював. Лічимо й спиняємо лише промахи: без
       правильного коду відповідь однакова, вгадувати тут нема чого. */
    if (type === 'gift-take') {
      if (giftStopped(env)) return reply({ ok: false, reason: 'off', left: 0, error: GIFT_STOPPED }, 200, cors);
      const num = clip(d.orderNum, 40).trim();
      const r = await giftLedger(env, ctx, 'take', { orderNum: num, code: clip(d.code, 60), from: fromOf(request) }, { tries: 2 });
      if (r.reason === 'often' || (r.reason === 'missing' && tooMany('num', request))) {
        return reply({ ok: false, reason: 'off', left: 0, error: 'Забагато спроб. Зачекайте хвилину.' }, 429, cors);
      }
      if (r.ok) return reply({ ok: true, gift: giftShare(r) }, 200, cors);
      return reply({
        ok: false, reason: r.down ? 'off' : r.reason, left: r.left || 0, error: r.down ? GIFT_OFF : r.error,
        ...(r.gone ? { gone: true } : {})
      }, 200, cors);
    }

    if (type === 'gift-list' || type === 'gift-set') {
      /* На відміну від решти службових запитів, без заданого
         ADMIN_KEY тут зачинено: за цими дверима самі коди. */
      if (!giftAdmin(env, d)) {
        return reply({
          ok: false, reason: 'key',
          error: env.ADMIN_KEY
            ? 'Невірний ключ адміністратора (ADMIN_KEY)'
            : 'Сертифікати відкриваються лише з ключем: задайте у воркері ADMIN_KEY (Settings → Variables and Secrets)'
        }, 403, cors);
      }
      const one = clip(d.orderNum, 40).trim();
      const r = type === 'gift-set' ? await giftSetNow(env, ctx, d)
        : await giftLedger(env, ctx, one ? 'row' : 'list', one ? { orderNum: one } : {}, { tries: 2 });
      return reply(r.down ? { ok: false, error: GIFT_OFF } : r, 200, cors);
    }

    /* --- Оплата карткою: Monobank --- */

    if (
      type === 'pay-create' || type === 'pay-status' || type === 'pay-refund' ||
      type === 'pay-link' || type === 'pay-receipt' || type === 'pay-receipt-send' ||
      type === 'pay-find' || type === 'pay-doubles' || type === 'pay-paid' ||
      type === 'pay-map'
    ) {
      // Усе, крім створення рахунку й перевірки стану, — тільки з адмінки
      const adminOnly = type !== 'pay-create' && type !== 'pay-status' && type !== 'pay-paid';
      if (adminOnly && env.ADMIN_KEY && d.key !== env.ADMIN_KEY) {
        return reply({ ok: false, error: 'Невірний ключ адміністратора (ADMIN_KEY)' }, 403, cors);
      }
      if (!env.MONO_TOKEN) {
        return reply({
          ok: false,
          ...(d.gift ? { giftError: true, reason: 'off', left: 0 } : {}),
          error: 'у воркері не задано MONO_TOKEN — токен еквайрингу Monobank (Settings → Variables and Secrets → Add → Secret → потім Deploy)'
        }, 400, cors);
      }

      /* Стан рахунку. Єдине джерело правди — сам Monobank: у нас
         оплата ніде не зберігається, тож і підробити її нікому. */
      if (type === 'pay-status') {
        const inv = clip(d.invoiceId, 60);
        if (!inv) return reply({ ok: false, error: 'Немає номера рахунку' }, 400, cors);
        const r = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(inv), { method: 'GET' });
        if (!r.ok) {
          return reply({ ok: false, error: r.data.errText || 'Monobank не відповів' }, 200, cors);
        }
        return reply({
          ok: true,
          status: r.data.status || '',
          failureReason: r.data.failureReason || '',
          amount: Math.round((Number(r.data.amount) || 0) / 100),
          reference: r.data.reference || '',
          at: r.data.modifiedDate || r.data.createdDate || ''
        }, 200, cors);
      }

      /* Чи оплачене замовлення — питання про ЗАМОВЛЕННЯ, а не про
         рахунок. Рахунків у нього може бути кілька: перший із
         кошика, потім надісланий листом, потім ще один із
         кабінету. Браузер памʼятає лише свій, і саме тому сторінка
         подяки писала «оплата не пройшла» над успішно оплаченим
         замовленням.

         Відповідь навмисно куца: чи оплачено й на скільки. Ні
         імені, ні адреси, ні складу — по номеру замовлення звідси
         не дізнатись нічого, чого покупець і так не бачить. */
      if (type === 'pay-paid') {
        const want = clip(d.orderNum || d.num, 40).trim();
        if (!want) return reply({ ok: false, error: 'Немає номера замовлення' }, 400, cors);

        /* Сертифікат. Коду у відповіді не буває ніколи: номер
           замовлення вгадується, а код — це гроші. Вгадувати теж не
           даємо: рахуємо номери, яких немає. */
        const buy = isGiftNum(want);
        if (mayGift(want) && tooMany('num', request)) {
          return reply({ ok: false, error: 'Забагато спроб. Зачекайте хвилину.' }, 429, cors);
        }
        let book = mayGift(want)
          ? await giftLedger(env, ctx, 'order', { orderNum: want, from: fromOf(request) }, { tries: 2 })
          : await giftLedger(env, ctx, 'order', { orderNum: want }, { ms: 1200 });
        if (book.reason === 'often') return reply({ ok: false, error: book.error }, 429, cors);
        if (mayGift(want) && (book.kind || book.down)) known('num', request);
        const answer = () => reply({
          ok: true,
          ...giftPaid(book),
          // чинний уже інший номер — а який, стороннім не кажемо
          ...(book.spend && book.spend.gone ? { paid: false, gone: true } : {}),
          ...(book.spend && book.spend.state === 'spent' ? { gift: giftShare(book) } : {}),
          ...(buy ? { buy } : {})
        }, 200, cors);
        // сертифікат закрив усе — банк про це замовлення не знає
        if (book.spend && book.spend.due === 0 && book.spend.state === 'spent') return answer();

        const seen = await monoStatement(env, 30);
        if (!seen.ok) {
          // банк мовчить, але реєстр уже бачив ці гроші
          if (book.kind && giftPaid(book).paid) return answer();
          return reply({ ok: false, error: seen.error }, 200, cors);
        }

        const pays = paysByNum(seen.list).get(want) || [];
        const paid = pays.reduce((n, x) => n + x.paid, 0);
        const back = pays.reduce((n, x) => n + x.back, 0);
        const latestPaid = seen.list.find((x) => String(x.reference || '') === want && x.status === 'success');
        /* Резервний повтор CAPI: якщо Meta була недоступна саме
           під час webhook, сторінка подяки дає ще одну спробу.
           Вона запасна, тож пропускає webhook уперед: рушивши
           разом, обидва не побачили б позначки sentAt і надіслали б
           ту саму покупку двічі. */
        if (paid - back > 0 && latestPaid) {
          ctx.waitUntil(sleep(5000).then(() => sendMetaPurchase(env, {
            ...latestPaid,
            amount: paid - back,
            reference: want
          })));
        }
        /* Другий шлях активації: вебхук міг не дійти. І другий шлях
           новин про повернення: виписка від них буває відстає, а
           реєстр уже знає, — тому відповідаємо за ним. */
        if (book.kind) {
          if (pays.length) book = await giftSettle(env, ctx, want, pays, 'thanks');
          return book.kind ? answer() : reply({ ok: false, error: LATER }, 200, cors);
        }
        /* Реєстр мовчить, а за цим номером може стояти сертифікат:
           «не знаю» — це не «не оплачено». */
        if (book.down && mayGift(want) && (buy || paid - back <= 0)) return reply({ ok: false, error: LATER }, 200, cors);
        if (paid > 0 && mayGift(want)) known('num', request);
        return reply({
          ok: true,
          paid: paid - back > 0 && !buy,
          refunded: paid > 0 && paid - back <= 0,
          amount: Math.round((paid - back) / 100),
          ...(buy ? { buy } : {})
        }, 200, cors);
      }

      /* Чек. Банк віддає два різні документи, і менеджерові
         потрібні обидва: фіскальний чек — той, що подається в
         податкову, а квитанція — те, що покупець звик називати
         чеком. Обидва приходять готовим PDF, який ми лише
         передаємо далі. */
      if (type === 'pay-receipt') {
        const inv = clip(d.invoiceId, 60);
        if (!inv) return reply({ ok: false, error: 'Немає номера рахунку' }, 400, cors);

        const [fiscal, receipt] = await Promise.all([
          monoCall(env, '/invoice/fiscal-checks?invoiceId=' + encodeURIComponent(inv), { method: 'GET' }),
          monoCall(env, '/invoice/receipt?invoiceId=' + encodeURIComponent(inv), { method: 'GET' })
        ]);

        const checks = (fiscal.data && fiscal.data.checks) || [];
        const done = checks.filter((c) => c && c.status === 'done');
        return reply({
          ok: !!(done.length || (receipt.data && receipt.data.file)),
          fiscal: done.map((c) => ({ id: c.id, type: c.type, taxUrl: c.taxUrl || '', file: c.file || '' })),
          receipt: (receipt.data && receipt.data.file) || '',
          error: done.length ? '' : (receipt.data && receipt.data.errText) || 'Чека ще немає — банк формує його за кілька хвилин після оплати'
        }, 200, cors);
      }

      /* Чек листом покупцеві. Той самий документ, що менеджер
         бачить у себе, — але вкладенням у лист, щоб не пересилати
         файл руками з власної пошти. */
      if (type === 'pay-receipt-send') {
        const inv = clip(d.invoiceId, 60);
        const to = String(d.to || '').trim();
        if (!inv) return reply({ ok: false, error: 'Немає номера рахунку' }, 400, cors);
        if (!EMAIL_RE.test(to)) return reply({ ok: false, error: 'Некоректний email отримувача' }, 400, cors);

        const [fiscal, receipt] = await Promise.all([
          monoCall(env, '/invoice/fiscal-checks?invoiceId=' + encodeURIComponent(inv), { method: 'GET' }),
          monoCall(env, '/invoice/receipt?invoiceId=' + encodeURIComponent(inv), { method: 'GET' })
        ]);
        const check = (((fiscal.data && fiscal.data.checks) || []).filter((c) => c && c.status === 'done'))[0];
        const files = [];
        if (check && check.file) files.push({ filename: 'fiskalnyi-chek.pdf', content: check.file });
        if (receipt.data && receipt.data.file) files.push({ filename: 'kvytantsiia.pdf', content: receipt.data.file });
        if (!files.length) {
          return reply({ ok: false, error: 'Чека ще немає — банк формує його за кілька хвилин після оплати' }, 200, cors);
        }

        const res = await sendMail(
          env, to,
          (d.lang === 'en' ? 'Receipt for order No. ' : 'Чек за замовленням №') + clip(d.orderNum || d.num, 40) + ' — REYTER',
          receiptHTML({ lang: d.lang, name: d.name, num: d.orderNum || d.num, taxUrl: (check && check.taxUrl) || '' }),
          env.MAIL_BCC,
          files
        );
        return reply(res, res.ok ? 200 : 502, cors);
      }

      /* Пошук оплати за номером замовлення.
         Рахунок міг загубитись: покупець платив за одним
         посиланням, а в замовленні лежало інше. Банк памʼятає всі
         платежі й знає номер замовлення в полі reference — тож
         знайти гроші можна навіть тоді, коли номер рахунку в нас
         не зберігся. */
      if (type === 'pay-find') {
        const want = clip(d.orderNum || d.num, 40).trim();
        if (!want) return reply({ ok: false, error: 'Немає номера замовлення' }, 400, cors);
        // 60 днів назад: далі шукати немає сенсу, повернення теж скінчились
        const r = await monoStatement(env, 60);
        if (!r.ok) return reply({ ok: false, error: r.error }, 200, cors);
        const found = r.list
          .filter((x) => String(x.reference || '') === want)
          .map((x) => {
            const back = refundedKop(x);
            return {
              invoiceId: x.invoiceId,
              status: x.status,
              amount: Math.round((Number(x.amount) || 0) / 100),
              refunded: Math.round(back / 100),
              at: x.date || '',
              card: x.maskedPan || ''
            };
          });
        return reply({ ok: true, found }, 200, cors);
      }

      /* Гроші за всіма замовленнями — одним запитом.
         Раніше адмінка питала стан кожного рахунку окремо: сто
         замовлень — сто запитів кожні пів хвилини. Тут одна
         виписка, а розкладаємо її за номерами замовлень уже самі.

         Рахуємо і повернення: часткове повернення інакше ніде не
         видно, і картка каже «оплачено», хоч половину грошей уже
         віддали. */
      if (type === 'pay-map') {
        const r = await monoStatement(env, 30);
        // банк мовчить — реєстр однаково має що сказати
        if (!r.ok) return reply({ ok: false, error: r.error, gifts: await giftSync(env, ctx, d, []) }, 200, cors);
        // без прототипу: номер приходить ззовні, і «constructor» — теж номер
        const map = Object.create(null);
        for (const x of r.list) {
          if (x.status !== 'success') continue;
          const ref = String(x.reference || '');
          if (!ref) continue;
          const back = refundedKop(x);
          const at = map[ref] || (map[ref] = { paid: 0, refunded: 0, count: 0, invoices: [] });
          at.paid += Number(x.amount) || 0;
          at.refunded += back;
          // за оплату рахуємо лише те, що лишилось у магазину
          if ((Number(x.amount) || 0) - back > 0) at.count += 1;
          at.invoices.push(x.invoiceId);
        }
        for (const ref of Object.keys(map)) {
          map[ref].paid = Math.round(map[ref].paid / 100);
          map[ref].refunded = Math.round(map[ref].refunded / 100);
        }
        return reply({ ok: true, map, gifts: await giftSync(env, ctx, d, r.list) }, 200, cors);
      }

      /* Подвійні списання — одним запитом на весь магазин.
         Питати виписку окремо на кожне замовлення означало б
         десятки запитів на кожне оновлення списку; тут вона одна,
         а групування за номером замовлення робимо вже в себе. */
      if (type === 'pay-doubles') {
        const r = await monoStatement(env, 30);
        if (!r.ok) return reply({ ok: false, error: r.error }, 200, cors);
        /* Повернені платежі лишаються у виписці зі станом
           success — про повернення каже cancelList. Тому гроші
           рахуємо як «оплачено мінус повернуто»: інакше замовлення,
           за яке вже все віддали, вічно значилось би оплаченим
           двічі. */
        const byRef = Object.create(null);
        for (const x of r.list) {
          if (x.status !== 'success') continue;
          const ref = String(x.reference || '');
          if (!ref) continue;
          const back = refundedKop(x);
          const left = (Number(x.amount) || 0) - back;
          if (left <= 0) continue;
          (byRef[ref] ||= []).push({
            invoiceId: x.invoiceId,
            amount: Math.round(left / 100),
            at: x.date || '',
            card: x.maskedPan || ''
          });
        }
        const doubles = Object.create(null);
        for (const [ref, list] of Object.entries(byRef)) if (list.length > 1) doubles[ref] = list;
        return reply({ ok: true, doubles }, 200, cors);
      }

      /* Повернення коштів. Сума — у гривнях; без неї Monobank
         повертає все. Скасувати можна лише те, що оплачено. */
      if (type === 'pay-refund') {
        const inv = clip(d.invoiceId, 60);
        if (!inv) return reply({ ok: false, error: 'Немає номера рахунку' }, 400, cors);

        /* Скільки за цим рахунком ще можна повернути. Банк на
           спробу повернути більше відповідає «wrong cancel amount
           or ccy» — правильна відповідь, але зрозуміти з неї
           нічого не можна. Тому питаємо банк самі: там видно
           і суму платежу, і все, що вже повернуто.

           Спершу — сам рахунок: повернень, які банк ще обробляє, у
           виписці немає, і решту порахували б разом із ними. */
        const whole = d.amount == null || d.amount === '';
        const uahs = whole ? 0 : typeof d.amount === 'number' || typeof d.amount === 'string' ? Number(d.amount) : NaN;
        /* Без суми банк повертає ВСЕ, тож хибне число — це відмова, а
           не «без суми». */
        if (!Number.isFinite(uahs) || uahs < 0 || (uahs > 0 && Math.round(uahs) === 0)) {
          return reply({ ok: false, error: 'Хибна сума повернення. Кошти не повернуто' }, 200, cors);
        }
        const own = await ownInvoice(env, inv, { pauses: [0, 500] });
        let bill = own && own !== 'foreign' ? own : null;
        if (!bill || !payOf(bill).paid) {
          bill = (await monoStatement(env, 30)).list.find((x) => x.invoiceId === inv) || bill;
        }
        const pay = bill ? payOf({ ...bill, invoiceId: inv }) : null;
        const kop = Math.round(uahs) * 100;
        if (pay && pay.paid) {
          const left = pay.paid - pay.back - pay.wait;
          const going = pay.wait ? ' Ще ' + Math.round(pay.wait / 100) + ' грн банк обробляє.' : '';
          if (left <= 0) {
            return reply({
              ok: false,
              error: !pay.back ? 'Повернення всієї суми вже йде:' + going.replace(' Ще', '') : 'За цим рахунком уже повернуто все (' + Math.round(pay.back / 100) + ' грн). Повертати більше нічого.' + going
            }, 200, cors);
          }
          if (kop > left) {
            return reply({
              ok: false,
              error: 'Повернути можна не більше ніж ' + Math.round(left / 100) + ' грн — решту вже повернули.' + going
            }, 200, cors);
          }
        }

        /* Повертаємо гроші за сертифікат — спершу закриваємо код: за
           секунди, поки банк думає, ним можна заплатити. Реєстр
           мовчить — не повертаємо нічого: гроші пішли б, а код жив. */
        const ref = String((bill && bill.reference) || clip(d.orderNum, 40).trim());
        const buy = isGiftNum(ref);
        const step = (name, more, tries) => giftLedger(env, ctx, 'refund', { orderNum: ref, invoice: inv, step: name, ...more }, { tries });
        const start = buy ? await step('start', { amount: kop, list: pay && pay.paid ? [pay] : [] }, 1) : {};
        if (start.down && !start.absent) {
          return reply({ ok: false, error: 'Кошти не повернуто: реєстр сертифікатів не відповів. ' + LATER }, 200, cors);
        }

        /* Часткове повернення вимагає валюти поруч із сумою:
           без ccy банк вважає запит хибним. Повне — це просто
           рахунок без суми. */
        const body = kop > 0 ? { invoiceId: inv, amount: kop, ccy: 980 } : { invoiceId: inv };
        const r = await monoCall(env, '/invoice/cancel', { method: 'POST', body: JSON.stringify(body) });
        const status = String(r.data.status || '');
        /* «Не відповів» — це не відмова: запит міг дійти, і повтор
           повернув би гроші вдруге. */
        const how = !r.status || r.status >= 500 ? 'lost' : !r.ok || status === 'failure' ? 'no' : status === 'processing' ? 'wait' : 'done';

        /* Рахуємо від того, що було ДО запиту: вебхук банку міг
           прибігти раніше, і відняли б двічі. */
        const base = pay && pay.paid ? pay : start.pay ? { invoice: inv, ...start.pay } : null;
        const going = base ? kop || base.paid - base.back - (base.wait || 0) : 0;
        const list = !base ? [] : how === 'done' ? [{ ...base, back: base.back + going }]
          : how === 'wait' ? [{ ...base, wait: (base.wait || 0) + going }] : [];
        let gift;
        if (buy && start.cert) {
          const end = await step(how, { newsId: start.newsId, list, counted: status === 'failure' }, 3);
          const cert = end.cert || start.cert;
          gift = { state: cert.state, note: cert.note };
        } else if (list.length && ref) {
          // звичайному замовленню реєстру чекати нема чого
          const done = giftSettle(env, ctx, ref, list, 'admin');
          if (mayGift(ref)) await done;
          else ctx.waitUntil(done);
        }
        if (!ref && how !== 'no') {
          ctx.waitUntil(tgSure(env, '🚨 ПОВЕРНЕННЯ за рахунком ' + inv + ': банк не назвав номера замовлення.\n' +
            'Якщо це був подарунковий сертифікат — заблокуйте його в адмінці'));
        }
        return reply({
          ok: how === 'done' || how === 'wait',
          status,
          ...(how === 'lost' ? { error: 'Банк не відповів, чи повернення пройшло. Перевірте в кабінеті банку, перш ніж повторювати' } : {}),
          ...(how === 'no' ? { error: r.data.errText || 'Monobank відмовив у поверненні' } : {}),
          at: r.data.modifiedDate || '',
          ...(gift ? { gift } : {})
        }, 200, cors);
      }

      /* ГОЛОВНИЙ ЗАПОБІЖНИК ВІД ПОДВІЙНОГО СПИСАННЯ.

         Перед тим як виставити рахунок, питаємо банк, чи за цим
         замовленням уже не платили. Виписка знає номер замовлення
         в полі reference, тож відповідь не залежить ні від того,
         які номери рахунків памʼятає браузер, ні від того, скільки
         старих посилань лишилось живими.

         Доти рішення ухвалював браузер: він знав свій рахунок, а
         посилання з листа — ні. 15.08.2026 покупець заплатив за
         листом, повернувся в кабінет, натиснув «оплатити ще раз» —
         і заплатив удруге. Такі помилки коштують не збоїв, а
         грошей і довіри, тож перевірка тепер там, де її не
         обійти. */
      const num = clip(d.orderNum || d.num, 40).trim();
      const isBuy = isGiftNum(num);
      const fromShop = type === 'pay-link';
      // на купівлю сертифіката інший сертифікат не діє
      const wantsGift = !isBuy && !!String(d.gift || '').trim();
      const code = clip(d.gift, 60);
      /* Просили сертифікат — кожна відмова про це каже. Інакше сайт
         не відрізнив би її від старого воркера, який про
         сертифікати не чув. */
      let slot = { bill() {}, free() {} };
      const refuse = (body, status = 200) => {
        slot.free();
        return reply({
          ok: false,
          ...(wantsGift && !body.paidAlready ? { giftError: true, reason: 'off', left: 0 } : {}),
          ...body
        }, status, cors);
      };
      /* Сертифікат закрив усе. Списано — «оплачено»; лише відкладено —
         «covered»: сайт записує замовлення й кличе gift-take. */
      const paidBy = (h, bill) => {
        slot.free();
        return reply({
          ok: true, ...(h.state === 'spent' ? { paid: true } : { covered: true }), amount: 0, invoiceId: '', pageUrl: '',
          gift: { code: h.code, off: h.amount, left: h.left },
          ...(bill ? {
            goods: bill.goods, discount: bill.discount, promoOff: bill.promoOff, loyalty: bill.loyalty, shipping: bill.shipping
          } : {}),
          email: { ok: false, skipped: true, error: '' }
        }, 200, cors);
      };
      const already = () => refuse({
        paidAlready: true, status: 'success', error: 'Замовлення №' + num + ' уже оплачене. Новий рахунок не виставлено.'
      });
      if (wantsGift && !fromShop && giftStopped(env)) return refuse({ reason: 'off', error: GIFT_STOPPED });
      if (wantsGift && !num) return refuse({ reason: 'num', error: 'Немає номера замовлення' }, 400);
      /* Менеджер вписує номер руками, і в нього бувають різні. */
      if (!fromShop && num && !NUM_RE.test(num)) return refuse({ reason: 'num', error: 'Хибний номер замовлення' }, 400);
      if (!fromShop && isBuy && tooMany('num', request)) {
        return refuse({ reason: 'often', error: 'Забагато спроб. Зачекайте хвилину.' }, 429);
      }

      // для сертифіката обрив звʼязку — така сама відмова зі словами
      const silent = (e) => {
        if (!isBuy && !wantsGift) throw e;
        return { ok: false, list: [], error: 'Не вдалося порахувати замовлення. Спробуйте за хвилину' };
      };
      const careful = mayGift(num) || wantsGift;
      const [seen, own] = await Promise.all([
        num ? monoStatement(env, 30, BILL_MS) : { ok: true, list: [] },
        num ? giftLedger(env, ctx, 'order', { orderNum: num, code, ...(isBuy && !fromShop ? { from: fromOf(request) } : {}) }, careful ? { tries: 2 } : { ms: 1200 }) : { kind: '' }
      ]);
      if (own.reason === 'often') return refuse({ reason: 'often', error: own.error }, 429);
      let book = own.spend || null;
      const pays = paysByNum(seen.list);
      if (book && book.gone) {
        if (pays.has(num)) await giftSettle(env, ctx, num, pays.get(num), 'pay');
        return refuse({
          reason: 'num', gone: true,
          error: fromShop && giftAdmin(env, d) ? 'Замість цього замовлення оформлено №' + book.gone : 'Ви оформили це замовлення ще раз, під іншим номером'
        });
      }
      if (!fromShop && isBuy && (own.kind || own.down)) known('num', request);

      /* Посилання з адмінки за замовленням, яке змінили після списання.
         Без цього рахунок був би на стару доплату: додали річ — різницю
         дарує магазин, прибрали — її переплачує покупець. */
      const fresh = { orderNum: num, total: d.total, shipping: Math.max(0, Math.min(5000, Math.round(Number(d.shipping) || 0))) };
      const next = fromShop && giftAdmin(env, d) && !!book && book.state === 'spent' && book.got === 0 && Number.isInteger(d.total)
        ? await giftLedger(env, ctx, 'price', { ...fresh, dry: true }, { tries: 2 }) : {};
      if (next.down) return refuse({ giftError: true, reason: 'off', error: LATER });
      const changed = !!next.changed;
      const covered = () => refuse({
        paidAlready: true, status: 'success', amount: 0,
        error: 'Замовлення №' + num + ' уже сплачено сертифікатом. Рахунок не потрібен.'
      });

      /* Сертифікат уже закрив усе. Відповідь могла загубитись
         дорогою — тоді повтор мусить почути те саме, а не
         списати вдруге. */
      if (book && book.state === 'spent' && book.due === 0 && !changed) {
        if (!wantsGift) return covered();
        const same = await giftLedger(env, ctx, 'hold', { orderNum: num, code, want: 0 }, { tries: 2 });
        if (!same.ok) return refuse(giftWhy(same));
        /* Розклад суми — лише коли кошик той самий, за який списано:
           повтор міг прийти вже з іншим. */
        const bill = await priceOrder(d, clip(d.idToken, 4000)).catch(() => null);
        return paidBy(same, bill && !bill.error && bill.goods - bill.discount === same.amount ? bill : null);
      }

      const paid = (pays.get(num) || []).find((x) => x.paid > x.back);
      if (paid) {
        // вебхук міг не дійти — заодно кажемо реєстру про гроші
        if (own.kind) await giftSettle(env, ctx, num, pays.get(num), 'pay');
        const sum = Math.round(paid.paid / 100);
        return refuse({
          paidAlready: true,
          status: 'success',
          invoiceId: paid.invoice,
          amount: sum,
          error: 'Замовлення №' + num + ' уже оплачене (' + sum + ' грн, рахунок ' + paid.invoice + '). Новий рахунок не виставлено.'
        });
      }
      /* Реєстр мовчить. Лише тепер, після виписки: хто вже заплатив,
         має почути саме це. Замовлення могло бути закрите
         сертифікатом, і рахунок узяв би за нього вдруге. */
      if (careful && own.down) {
        return refuse(wantsGift
          ? { reason: 'off', error: GIFT_OFF }
          : { giftError: true, reason: 'off', error: LATER });
      }
      if (isBuy && !own.cert) {
        return refuse({ reason: 'missing', error: 'Замовлення №' + num + ' не знайдено. Оформіть сертифікат ще раз.' });
      }
      /* Виписка сягає 30 днів, реєстр памʼятає довше. */
      if (isBuy && own.cert.state === 'blocked') {
        return refuse({ reason: 'blocked', error: 'Це замовлення закрито. Напишіть нам — розберемося.' });
      }
      if ((isBuy && own.cert.state !== 'waiting') || (book && book.state === 'spent' && book.got >= book.due && !changed)) return already();
      /* Виписка не прийшла. За цим номером могли вже заплатити за
         посиланням, про яке браузер не знає, — і другий рахунок узяв би
         гроші вдруге. Відмову банку сюди не рахуємо: він живий, просто
         зайнятий, і спиняти через це всі оплати не можна. */
      if (seen.silent) return refuse({ ...(careful ? { giftError: true, reason: 'off' } : {}), error: NO_STATEMENT });

      const older = [
        clip(d.previousInvoiceId, 60),
        ...(Array.isArray(d.previousInvoiceIds) ? d.previousInvoiceIds.slice(0, 10).map((x) => clip(x, 60)) : [])
      ].filter(Boolean);

      /* Сертифікат закривав усе, рахунку не було, а людина передумала й
         платить карткою. Коду вона вже не шле, але телефон той самий. */
      const again = !!book && book.state === 'held' && !own.invoice && book.due === 0 && !!book.tail &&
        phone9(d.phone) === book.tail;

      /* За цим номером уже є сертифікат або його рахунок. Номер можна
         вгадати, тож розпоряджатись ними має право той, хто знає код
         чи сам рахунок. Решті — відмова, а не другий рахунок: два
         живі посилання — це дві оплати. Та коли за першим уже
         платять, людина має почути саме це. */
      let guest = again && !own.same; // знає лише телефон
      if (book && !fromShop && (own.invoice || book.state === 'held') &&
          !own.same && !(own.invoice && older.includes(own.invoice)) && !again) {
        const state = own.invoice ? await invoiceState(env, own.invoice) : '';
        if (PAYING.includes(state)) return refuse(alreadyPaying(own.invoice, state));
        /* Сертифікат відпустили, і платять карткою повну ціну. Живий
           рахунок стороннім не гасити, а своїм з іншого пристрою досить
           телефону. Мертвий нікого не стереже. */
        const back = book.state === 'back';
        if (back && state === '?') return refuse({ ...(careful ? { giftError: true } : {}), reason: 'off', error: BANK_SILENT });
        if (!back || !['expired', 'reversed'].includes(state)) {
          guest = back && !wantsGift && !!book.tail && phone9(d.phone) === book.tail;
          if (!guest) return refuse({ reason: 'num', error: 'За цим номером уже оформлено інше замовлення. Оформіть нове.' });
        }
      }
      /* Номер замовлення із сертифікатом довший за звичайний: за ним
         воркер і впізнає, що питати треба реєстр. Коротший — лише той,
         де сертифікат уже списував менеджер. */
      if (wantsGift && !SPEND_RE.test(num) && !own.same) {
        return refuse({ reason: 'num', error: 'Цей номер не підходить для сертифіката. Оформіть нове замовлення.' });
      }
      /* Покупець повернувся до оплати сертифіката, а рахунок ще живий:
         сума та сама, тож і сторінка та сама. Посилання з адмінки —
         навпаки, завжди нове, а старе гасне. */
      if (isBuy && !fromShop && own.invoice && own.page) {
        const state = await invoiceState(env, own.invoice);
        if (PAYING.includes(state)) return refuse(alreadyPaying(own.invoice, state));
        if (state === '?') return refuse({ reason: 'off', error: BANK_SILENT });
        if (state === 'created') {
          const same = giftBill(own.cert, d.lang);
          return reply({
            ok: true, invoiceId: own.invoice, pageUrl: own.page, amount: same.total, goods: same.goods,
            discount: 0, promoOff: 0, loyalty: 0, shipping: same.shipping, email: { ok: false, skipped: true, error: '' }
          }, 200, cors);
        }
      }

      /* Скільки разів поспіль можна просити рахунок. Після перевірок —
         відмовляти тому, за кого вже заплатили, немає сенсу, — але до
         того, як гасити старий: чужий запит не має лишати людину без
         жодного. З тієї ж причини тут і кошик. */
      /* Менеджер із ключем лічильника не займає й на ньому не спиняється:
         його посилання не має залежати від того, хто ще просить. */
      if (!(fromShop && giftAdmin(env, d))) slot = tooOften(num, fromOf(request));
      if (slot.error) {
        const { error } = slot;
        slot = { bill() {}, free() {} };
        return refuse({ error, ...(isBuy ? { reason: 'often' } : {}) }, 429);
      }

      /* Рахунок для покупця. Ціни бере з каталогу сам воркер —
         від сайту приймається лише перелік товарів. */

      /* Посилання з адмінки — на суму ЗАМОВЛЕННЯ. Рахувати знижку
         заново не можна: рівня без токена покупця не видно, а код
         міг закінчитись, і людина дістала б рахунок більший за
         обіцяний. Віримо лише справжньому ключу: без заданого
         ADMIN_KEY сюди потрапляє будь-хто. */
      const fromAdmin = type === 'pay-link' && !!env.ADMIN_KEY && d.key === env.ADMIN_KEY;
      const agreed = fromAdmin && Number.isFinite(d.discount) && d.discount >= 0 ? Math.round(d.discount) : null;
      const bill = isBuy ? giftBill(own.cert, d.lang) : await priceOrder(d, clip(d.idToken, 4000), agreed).catch((e) => {
        slot.free();
        return silent(e);
      });
      if (bill.error) return refuse({ error: bill.error }, 400);
      /* Телефон покупця можна й знати. Тож відпускаємо відкладене під
         схожу суму, а не під річ за гривню: оплачена гривня замкнула б
         чуже замовлення. Рівність не вимагаємо — товар міг подешевшати. */
      if (guest && !fromShop && bill.total * 2 < book.amount + book.due) {
        return refuse({ reason: 'num', error: 'Кошик змінився. Оформіть нове замовлення.' });
      }
      /* Чи код узагалі діє — до того, як гасити рахунок. Уже списаному
         за цим номером вільний залишок не потрібен. */
      if (wantsGift && (own.invoice || older.length) && !(own.same && book.state === 'spent')) {
        const look = await giftLedger(env, ctx, 'look', { code }, { tries: 2 });
        if (!look.ok) return refuse(giftWhy(look));
      }

      /* Спроб могло бути кілька, і якась до нас не дійшла: тоді за нею не
         видно попередньої. Тож сайт називає всі. */
      const olds = fromShop || isBuy || !num ? [] : giftOlds(d, num);
      if (olds.length) {
        const stop = await giftReplace(env, ctx, num, olds, pays, seen.ok);
        if (stop) return refuse(stop);
      }

      /* Новий рахунок скасовує старий. Без цього в замовлення
         веде два живі посилання — те, що покупець відкрив на
         сайті, і те, що менеджер надіслав листом, — і заплатити
         можна за обома. Саме так 14.08.2026 гроші пройшли за
         посиланням, про яке адмінка вже не знала: чек є, а
         замовлення значиться неоплаченим.

         Старий уже оплачено або не вдалось погасити — нового не буде:
         інакше з людини візьмуть двічі. */
      for (const previous of new Set([own.invoice, ...older].filter(Boolean))) {
        const state = await killInvoice(env, previous, num);
        if (PAYING.includes(state)) return refuse(alreadyPaying(previous, state));
        if (state) return refuse({ reason: 'off', error: BANK_SILENT });
      }
      const dead = own.invoice || '';
      if (changed) {
        if (next.due > bill.goods - bill.discount + bill.shipping) {
          return refuse({ reason: 'num', error: 'Сума замовлення більша за товари й доставку. Перевірте його й спробуйте ще раз.' });
        }
        const now = await giftLedger(env, ctx, 'price', { ...fresh, dead }, { tries: 2 });
        if (!now.ok) return refuse({ giftError: true, reason: 'off', error: now.down ? LATER : TRY_AGAIN });
        if (now.spend) {
          book = now.spend;
          own.rev = now.rev;
        }
        if (book.due === 0 && !wantsGift) return covered();
      }

      /* Сертифікат — це оплата, а не знижка: він закриває те, що
         лишилось після промокоду й рівня, і доставки не чіпає.
         total у priceOrder не буває меншим за гривню, тож доплату
         рахуємо з його складових самі. */
      let total = bill.total;
      let hold = null;
      let rev;
      if (wantsGift) {
        hold = await giftHold(env, ctx, {
          orderNum: num, code, want: bill.goods - bill.discount, shipping: bill.shipping, phone: clip(d.phone, 40), olds
        }, dead, pays);
        if (!hold.ok) return refuse(hold.paying ? alreadyPaying(hold.invoice, hold.paying) : giftWhy(hold));
      } else if (book && book.state === 'spent') {
        // списано менеджером, лишилась доплата; коду в запиті немає — немає й у відповіді
        hold = { state: 'spent', code: '', amount: book.amount - book.returned, due: book.due, got: book.got, left: own.left, rev: own.rev };
      } else if (book) {
        /* Те саме замовлення, але вже без сертифіката: бронь
           вертається на код, а реєстр памʼятає повну ціну, щоб
           ці гроші не сплутати з доплатою. */
        const free = await giftLedger(env, ctx, 'release', { orderNum: num, dead, rev: own.rev, plain: total, who: 'pay' }, { tries: 2 });
        if (free.reason === 'spent') return already();
        if (!free.ok) return refuse({ giftError: true, reason: 'off', error: free.down ? LATER : TRY_AGAIN });
        rev = free.rev;
      }
      if (isBuy) rev = own.rev;
      if (hold) {
        rev = hold.rev;
        if (hold.due === 0) return paidBy(hold, bill);
        if (hold.state === 'spent' && hold.got >= hold.due) return already();
        total = hold.due;
        // списано руками, а кошик прийшов менший: рахунок за нього не склався б
        if (total > bill.goods - bill.discount + bill.shipping) {
          return refuse({ reason: 'num', error: 'Кошик змінився. Оформіть нове замовлення.' });
        }
      }

      const made = await openInvoice(env, ctx, {
        total,
        lines: bill.lines,
        discount: bill.discount,
        shipping: bill.shipping,
        num,
        lang: d.lang,
        gift: !!hold,
        // власна адреса: беремо з самого запиту, щоб не тримати її ще й у налаштуваннях
        hook: new URL(request.url).origin + '/mono'
      }, rev, isBuy || !!hold);
      if (made.ok || made.billed) slot.bill();
      if (!made.ok) {
        // рахунку немає — тримати гроші на сертифікаті немає за що
        if (hold && hold.state === 'held' && !made.stale) {
          await giftLedger(env, ctx, 'release', { orderNum: num, rev, who: 'pay' }, { tries: 2 });
        }
        return refuse({ error: made.error, ...(isBuy ? { reason: 'bank' } : {}) });
      }

      /* Рахунок без сертифіката, а поки його робили, за цим номером
         списали: друга вкладка чи менеджер руками. Рахунок ще ніхто не
         бачив — гасимо, інакше за замовлення заплатять двічі. */
      if (!hold && !isBuy && num) {
        const now = await giftLedger(env, ctx, 'order', { orderNum: num }, careful ? { tries: 2 } : { ms: 1200 });
        if ((now.spend && now.spend.state !== 'back') || (careful && now.down)) {
          await killInvoice(env, made.invoiceId);
          return refuse({ giftError: true, reason: 'off', error: now.down ? LATER : TRY_AGAIN });
        }
      }

      /* Контекст CAPI записуємо після того, як банк дав invoiceId,
         але до того, як віддаємо покупцеві сторінку оплати. Так
         навіть дуже швидкий webhook уже знайде потрібний запис. */
      try {
        await rememberMetaPurchase(env, request, d, bill, made.invoiceId, type);
      } catch (e) {
        // Оплату не блокуємо через аналітику, але причина лишається
        // у структурованому логу Cloudflare.
        console.error('meta_capi_context_failed', {
          message: clip(e && e.message ? e.message : String(e || ''), 180)
        });
      }

      /* Рахунок із адмінки ще й летить покупцеві листом: інакше
         менеджерові довелося б копіювати посилання руками. */
      let mail = { ok: false, skipped: true, error: '' };
      if (type === 'pay-link') {
        const to = String(d.to || '').trim();
        if (EMAIL_RE.test(to)) {
          const en = d.lang === 'en';
          mail = await sendMail(
            env, to,
            (en ? 'Payment for order No. ' : 'Оплата замовлення №') + clip(d.orderNum || d.num, 40) + ' — REYTER',
            payHTML({
              lang: d.lang,
              name: d.name,
              num: d.orderNum || d.num,
              total,
              url: made.pageUrl
            }),
            env.MAIL_BCC
          );
        } else {
          mail = { ok: false, error: 'Некоректний email отримувача' };
        }
      }

      return reply({
        ok: true,
        invoiceId: made.invoiceId,
        pageUrl: made.pageUrl,
        amount: total,
        goods: bill.goods,
        discount: bill.discount,
        promoOff: bill.promoOff,
        loyalty: bill.loyalty,
        shipping: bill.shipping,
        ...(hold ? { gift: { code: hold.code, off: hold.amount, left: hold.left } } : {}),
        email: mail
      }, 200, cors);
    }

    /* --- Замовлення: лист покупцю + сповіщення магазину --- */

    if (!(Array.isArray(d.items) && d.items.length)) {
      return reply({ ok: false, error: 'Порожнє замовлення' }, 400, cors);
    }

    /* Сайт чекає на лист півтори секунди й веде людину в банк, а
       роботу за закритим зʼєднанням Cloudflare може кинути. */
    const sent = sayOrder(env, ctx, d);
    ctx.waitUntil(sent.catch(() => {}));
    return reply(await sent, 200, cors);
  }
};

/* Браузер пішов — Cloudflare обриває все, чого не віддали в
   waitUntil. Для листа чи складу це байдуже, а гроші між двома
   кроками лишати не можна: банк уже повернув, а реєстр не почув;
   рахунок погашено, а суму не змінено. Тому запит про гроші (stay)
   доводимо до кінця, хоч би хто на нього вже не чекав. */
export default {
  fetch(request, env, ctx) {
    const stay = () => ctx.waitUntil(work.catch(() => {}));
    const work = routes.answer(request, env, ctx, stay);
    return work;
  }
};

/** Замовлення: лист покупцю й повідомлення магазину. */
async function sayOrder(env, ctx, d) {
  /* Про сертифікат у цьому запиті розповідає браузер, а числа,
     контакт і суми беремо з реєстру. */
  const [truth, instead] = await Promise.all([giftTruth(env, ctx, d), giftInstead(env, ctx, d)]);
  const letter = truth.letter || truth.d;
  const to = String(truth.d.to || '').trim();
  const wantsMail = !!to && truth.mail;

  const [mail, tg] = await Promise.all([
    wantsMail
      ? (EMAIL_RE.test(to)
          ? sendMail(
              env, to,
              (d.lang === 'en' ? 'Order No. ' : 'Замовлення №') + clip(d.orderNum, 40) + ' — REYTER',
              letterHTML(letter, truth.say),
              env.MAIL_BCC
            )
          : Promise.resolve({ ok: false, error: 'Некоректний email отримувача' }))
      : Promise.resolve({ ok: false, skipped: true, error: truth.mail ? 'Покупець не вказав email' : truth.why || 'Такої купівлі немає в реєстрі' }),
    // silent — перевірка листа з адмінки: у Telegram не шумимо
    d.silent === true
      ? Promise.resolve({ ok: false, sent: 0, total: 0, skipped: true, error: '' })
      : tgSend(env, orderText(shopWords(truth.shop), { ...truth, instead }))
  ]);

  // ok = хоч один канал спрацював; сайт розбирає деталі й за
  // потреби вмикає резервні способи
  return {
    ok: mail.ok || tg.ok,
    email: mail,
    telegram: tg,
    id: mail.id
  };
}
