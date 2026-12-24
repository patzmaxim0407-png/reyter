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
const TG_LIMIT = 3900; // Telegram обриває повідомлення на 4096

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* Обрізаємо все, що приходить ззовні, щоб лист не роздували */
function clip(s, max) {
  return String(s == null ? '' : s).slice(0, max);
}

function letterHTML(d) {
  const en = d.lang === 'en';

  const T = en ? {
    hi: 'Hello',
    got: 'We have received your order — thank you 💙',
    items: 'Your order', total: 'Total', delivery: 'Delivery',
    goods: 'Items', discount: 'Discount', shippingCost: 'Shipping',
    next: 'Our manager will contact you shortly to confirm the order. You can track its status in your account.',
    confirm: 'We will contact you via',
    gift: 'Gift card', due: 'To pay', left: 'Left on the gift card',
    giftGot: 'We have received your gift card order — thank you 💙',
    giftNext: 'As soon as the payment goes through, we will prepare the gift card and our manager will send it.',
    giftNominal: 'Amount', giftName: 'Made out to', giftTo: 'Where to',
    track: 'Track my order', slogan: 'Character is REYTER!'
  } : {
    hi: 'Вітаємо',
    got: 'Ми отримали ваше замовлення — дякуємо 💙',
    items: 'Ваше замовлення', total: 'Разом', delivery: 'Доставка',
    goods: 'Товари', discount: 'Знижка', shippingCost: 'Доставка',
    next: 'Найближчим часом менеджер звʼяжеться з вами для підтвердження. Статус замовлення можна відстежувати у своєму кабінеті.',
    confirm: 'Звʼяжемось із вами через',
    gift: 'Сертифікат', due: 'До сплати', left: 'На сертифікаті лишиться',
    giftGot: 'Ми отримали ваше замовлення на подарунковий сертифікат — дякуємо 💙',
    giftNext: 'Щойно оплата пройде, ми оформимо сертифікат, і менеджер його надішле.',
    giftNominal: 'Номінал', giftName: 'На імʼя', giftTo: 'Куди',
    track: 'Відстежити замовлення', slogan: 'Характер — це REYTER!'
  };

  /* Код у листі не згадуємо ніде: листи пересилають, а код — це
     гроші. */
  const buy = d.giftBuy && typeof d.giftBuy === 'object' ? d.giftBuy : null;
  const gift = !buy && d.gift && typeof d.gift === 'object' ? d.gift : null;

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
    '<tr>' +
      '<td style="padding:12px 0 0;' + (hasBreakdown ? 'border-top:1px solid #eeeeee;' : '') +
        'font-size:16px;font-weight:800;color:' + INK + '">' + T.total + '</td>' +
      '<td style="padding:12px 0 0;' + (hasBreakdown ? 'border-top:1px solid #eeeeee;' : '') +
        'font-size:18px;font-weight:800;text-align:right;white-space:nowrap;color:' + INK + '">' +
        esc(clip(d.total, 40)) + '</td>' +
    '</tr>' +
    (gift
      ? sumRow(T.gift, '−' + esc(clip(gift.off, 30))) +
        sumRow('<strong>' + T.due + '</strong>', '<strong>' + esc(clip(gift.due, 30)) + '</strong>') +
        (gift.left ? sumRow(T.left, esc(clip(gift.left, 30))) : '')
      : '');

  const giftBox = (label, value) =>
    value ? '<strong>' + label + ':</strong> ' + esc(clip(value, 300)) + '<br>' : '';

  return (
    '<div style="margin:0;padding:24px 12px;background:#fcf8f0;font-family:Helvetica,Arial,sans-serif">' +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" ' +
        'style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden">' +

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
          (d.note
            ? '<p style="margin:12px 0 0;font-size:14px;line-height:1.6;color:#6e6a5e">' + esc(clip(d.note, 200)) + '</p>'
            : '') +
        '</td></tr>' +

        (buy
          ? '<tr><td style="padding:18px 26px 0">' +
              '<div style="background:#fcf8f0;border-radius:12px;padding:14px 16px;font-size:14px;color:#171b26">' +
                giftBox(T.giftNominal, buy.nominal) + giftBox(T.giftName, buy.toName) + giftBox(T.giftTo, buy.to) +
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
          '<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#6e6a5e">' + (buy ? T.giftNext : T.next) + '</p>' +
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
   тож номінал, імʼя й адреса стоять окремими рядками. */
function giftOrderText(d) {
  const b = d.giftBuy;
  const online = b.kind === 'online';
  const L = ['🎁 НОВИЙ СЕРТИФІКАТ №' + clip(d.orderNum, 40), '⏳ Не оплачено — код зʼявиться після оплати', ''];

  if (d.name) L.push('👤 ' + clip(d.name, 80));
  if (d.phone) L.push('📞 ' + clip(d.phone, 40));
  if (d.to) L.push('✉️ ' + clip(d.to, 120));

  L.push('', 'Номінал: ' + clip(b.nominal, 40), 'На імʼя: ' + clip(b.toName, 80));
  L.push((online ? '💻 Електронний → надіслати ' : '🖨 Друкований → ') + clip(b.to, 300));
  if (b.shipNote) L.push('Доставка: ' + clip(b.shipNote, 80));
  L.push('', '💰 Разом: ' + clip(d.total, 40));
  if (d.comment) L.push('', '💬 ' + clip(d.comment, 500));
  return L.join('\n');
}

function orderText(d) {
  if (d.giftBuy && typeof d.giftBuy === 'object') return giftOrderText(d);
  const L = [];

  L.push('🛍 НОВЕ ЗАМОВЛЕННЯ №' + clip(d.orderNum, 40));
  if (d.source) L.push('Звідки: ' + clip(d.source, 40));
  L.push('');

  if (d.name) L.push('👤 ' + clip(d.name, 80));
  if (d.phone) L.push('📞 ' + clip(d.phone, 40));
  if (d.to) L.push('✉️ ' + clip(d.to, 120));
  if (d.delivery) L.push('📦 ' + clip(d.delivery, 200));
  if (d.confirm) L.push('☎️ Підтвердити: ' + clip(d.confirm, 120));

  L.push('');
  (d.items || []).slice(0, 50).forEach((i) => {
    L.push('• ' + clip(i.name, 120) +
      (i.category ? ' — ' + clip(i.category, 60) : '') +
      (i.size ? ' (' + clip(i.size, 20) + ')' : '') +
      ' × ' + (Number(i.qty) || 1) +
      ' — ' + clip(i.sum, 40));
    (i.parts || []).slice(0, 10).forEach((x) => L.push('    – ' + clip(x, 80)));
  });

  L.push('');
  if (d.discount || d.shipping) L.push('Товари: ' + clip(d.subtotal || d.total, 40));
  if (d.discount) {
    L.push('Знижка' + (d.promoCode ? ' (' + clip(d.promoCode, 30) + ')' : '') +
      ': −' + clip(d.discount, 30));
  }
  if (d.shipping) L.push('Доставка: ' + clip(d.shipping, 30));
  L.push('💰 Разом: ' + clip(d.total, 40));
  if (d.gift && typeof d.gift === 'object') {
    L.push('🎁 Сертифікат ' + clip(d.gift.code, 20) + ': −' + clip(d.gift.off, 30) +
      (d.gift.left ? ' · лишилось ' + clip(d.gift.left, 30) : ''));
    L.push('💰 До сплати: ' + clip(d.gift.due, 30));
  }
  // сума не збігається з рахунком — менеджер має це побачити тут-таки
  if (d.note) L.push('⚠️ ' + clip(d.note, 200));

  if (d.comment) L.push('', '💬 ' + clip(d.comment, 500));

  const text = L.join('\n');
  return text.length > TG_LIMIT ? text.slice(0, TG_LIMIT) + '\n…' : text;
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
        <p style="margin:0 0 20px;font-size:20px"><b>${T.sum}: ${esc(String(d.total))} ${en ? 'UAH' : 'грн'}</b></p>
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
 *  не перераховуємо. Лише для запитів із ключем адміністратора. */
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
   Тому питаємо місяцями й склеюємо. */
async function monoStatement(env, days = 30, ms = 0) {
  const now = Math.floor(Date.now() / 1000);
  const window = 30 * 24 * 3600;
  const out = [];
  for (let back = 0; back < days * 24 * 3600; back += window) {
    const to = now - back;
    const from = Math.max(now - days * 24 * 3600, to - window);
    const r = await monoCall(env, '/statement?from=' + from + '&to=' + to, {
      method: 'GET',
      ...(ms ? { signal: AbortSignal.timeout(ms) } : {})
    });
    if (!r.ok) return { ok: false, error: (r.data && r.data.errText) || 'Виписка недоступна', list: out };
    out.push(...((r.data && r.data.list) || []));
    if (from <= now - days * 24 * 3600) break;
  }
  return { ok: true, error: '', list: out };
}

async function monoCall(env, path, init) {
  const res = await fetch(MONO + path, {
    ...init,
    headers: { 'X-Token': env.MONO_TOKEN, 'Content-Type': 'application/json', ...(init && init.headers) }
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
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
/** Скільки рахунків на одне замовлення за десять хвилин. */
const PER_ORDER = 5;
/** І скільки на весь магазин за хвилину. */
const PER_MINUTE = 60;

function tooOften(ref) {
  const now = Date.now();
  // прибираємо старе, щоб мапа не росла нескінченно
  for (const [k, times] of SEEN) {
    const live = times.filter((t) => now - t < 600_000);
    if (live.length) SEEN.set(k, live);
    else SEEN.delete(k);
  }

  const all = [...SEEN.values()].flat().filter((t) => now - t < 60_000);
  if (all.length >= PER_MINUTE) return 'Забагато запитів на оплату. Спробуйте за хвилину.';

  const key = String(ref || 'без-номера');
  const mine = (SEEN.get(key) || []).filter((t) => now - t < 600_000);
  if (mine.length >= PER_ORDER) {
    return 'Для цього замовлення вже виставляли кілька рахунків. Зачекайте десять хвилин або напишіть нам.';
  }
  SEEN.set(key, [...mine, now]);
  return '';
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
    try {
      const r = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(invoiceId), {
        method: 'GET',
        signal: AbortSignal.timeout(ms)
      });
      if (r.status === 400 || r.status === 404) return 'foreign';
      if (r.ok && r.data && r.data.status) {
        last = r.data;
        if (!fits || fits(last)) return last;
      }
    } catch (e) {
      // мережа або тайм-аут — пробуємо ще
    }
  }
  return last;
}

/* Скільки за рахунком повернули, у копійках. Невдалі спроби банк
   лишає в тому ж переліку — грошей вони не рухали. finalAmount є
   не всюди: у виписці його немає, і це ще не «повернули все». */
function refundedKop(inv) {
  const amount = Number(inv.amount) || 0;
  const back = (Array.isArray(inv.cancelList) ? inv.cancelList : [])
    .filter((c) => c && c.status !== 'failure')
    .reduce((n, c) => n + (Number(c.amount) || 0), 0);
  const final = Number(inv.finalAmount) || 0;
  const gone = back || (final || inv.status === 'reversed' ? amount - final : 0);
  return Math.max(0, Math.min(amount, gone));
}

/** Скільки з платежу лишилось у магазину, копійки. */
function netKop(inv) {
  if (inv.status !== 'success' && inv.status !== 'reversed') return 0;
  return (Number(inv.amount) || 0) - refundedKop(inv);
}

/* Про що вже написали. KV памʼятає між ізолятами, але щойно
   записане бачить не одразу — тож поруч лежить памʼять самого
   ізолята: повтор банку найчастіше приходить за секунду. */
const TOLD = new Set();
const TOLD_TTL = 7 * 24 * 60 * 60;

/* Банк уже дістав 200 і вдруге не напише: якби здались одразу,
   новина про гроші зникла б через секундний збій Telegram. */
async function tgSure(env, text, entities) {
  const sent = await tgSend(env, text, entities);
  if (sent.ok) return sent;
  await sleep(2000);
  return tgSend(env, text, entities);
}

async function tellOnce(env, key, text) {
  if (TOLD.has(key)) return;
  if (TOLD.size > 500) TOLD.clear();
  TOLD.add(key);

  /* Сховища немає або воно впало — пишемо: краще двічі, ніж
     жодного разу. */
  const seen = env.CAPI_PENDING ? await env.CAPI_PENDING.get(key).catch(() => null) : null;
  if (seen) return;

  const sent = await tgSure(env, text);
  if (!sent.ok) {
    TOLD.delete(key);
    console.error('mono_webhook_telegram_failed', { message: clip(sent.error, 180) });
    return;
  }
  if (env.CAPI_PENDING) {
    await env.CAPI_PENDING.put(key, '1', { expirationTtl: TOLD_TTL }).catch(() => {});
  }
}

/** Новина про гроші: звірити з банком, написати в Telegram і,
 *  якщо це оплата, у Meta.
 *
 *  Замовлення, де є сертифікат, вебхук звіряє сам, ще до «ok»:
 *  bank — що відповів банк, gift — що сказав реєстр. Для решти
 *  обидва порожні, і звірка — тут. */
async function moneyNews(env, w, gift = { kind: '' }, bank) {
  const id = clip(String(w.invoiceId || ''), 60);
  const buy = isGiftNum(w.reference);
  if (bank === undefined) bank = await ownInvoice(env, id);
  /* Замовлення з доплатою банк удруге не принесе — йому скажуть
     «ok». Тож реєстр і банк допитуємо тут, без поспіху. */
  if (!buy && bank !== 'foreign' && (gift.unsure || (gift.down && !gift.absent))) {
    if (gift.down) gift = await giftLedger(env, 'order', { orderNum: String(w.reference || '') }, 2);
    if (gift.kind) {
      if (!bank || !bankAgrees(bank, w)) {
        bank = await ownInvoice(env, id, { pauses: [500, 1500, 3000], fits: (x) => bankAgrees(x, w) }) || bank;
      }
      if (!bank) gift = { ...gift, unsure: true };
      else if (bank !== 'foreign') gift = await giftCredit(env, w, bank, gift);
    }
  }
  if (bank === 'foreign') {
    console.warn('mono_webhook_foreign_invoice', { status: w.status });
    return;
  }

  const jobs = [];
  /* Реєстр щось змінив — про це своє повідомлення, раз на зміну.
     Блокування виняток: лист про повернення скаже про нього сам. */
  const settled = !!gift.kind && !gift.down && !gift.unsure;
  if (settled && gift.event && !(w.status === 'reversed' && gift.event === 'blocked')) {
    jobs.push(giftAnnounce(env, String(w.reference), gift, id));
  }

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
  const uah = (kop) => clip(String(Math.round((Number(kop) || 0) / 100)), 12);
  /* Незвірене мусить бути видно з ПЕРШОГО рядка: на телефоні
     читають лише його. А «банк мовчить» можна й підлаштувати —
     загнати нас зайвими запитами в 429 і підсунути чужий лист. */
  const title = (good, plain) => (sure ? good : '⚠️ НЕ ЗВІРЕНО З БАНКОМ: ' + plain) + ' ';
  const tail =
    '\nЗамовлення №' + clip(String(inv.reference || ''), 40) +
    '\nРахунок ' + id +
    (sure ? '' : '\nПеревірте в адмінці, перш ніж відправляти') +
    (settled && w.status === 'reversed' ? giftAfterRefund(gift) : '') +
    giftWarning(String(inv.reference || ''), gift, w.status);
  /* Банк повторить лист, і тоді новина буде вже справжня: під тим
     самим ключем вона б не пройшла. */
  const key = (what) => 'told:' + id + ':' + what + (waits ? ':wait' : '');

  if (w.status === 'success') {
    if (!gone) {
      if (!settled) {
        jobs.push(tellOnce(env, key('success'), title('💳 ОПЛАЧЕНО', 'оплата') + uah(inv.amount) + ' грн' + tail));
      }
      if (sure || !buy) jobs.push(sendMetaPurchase(env, inv));
    }
  } else {
    const amount = Number(inv.amount) || 0;
    const back = refundedKop(inv);
    jobs.push(tellOnce(
      env,
      // часткових повернень буває кілька, і про кожне треба знати
      key('reversed:' + back),
      title('↩️ ПОВЕРНЕНО', 'повернення') + uah(back) + ' грн' +
        (back < amount ? ' із ' + uah(amount) + ', лишилось ' + uah(amount - back) + ' грн' : '') +
        tail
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

   Реєстр може не відповісти. Тоді не працюють самі сертифікати, а
   звичайні оплати йдуть так, ніби його й не було.
   ============================================================ */

const GIFT_OFF = 'Сертифікати зараз недоступні. Спробуйте за кілька хвилин';
const TRY_AGAIN = 'Замовлення щойно змінилось. Спробуйте ще раз';
const BANK_SILENT = 'Банк не відповів, що з попереднім рахунком. Спробуйте за хвилину';
/** Стани, у яких гроші вже в дорозі: такий рахунок не чіпаємо. */
const PAYING = ['success', 'hold', 'processing'];
/** Бронь без рахунку, старша за це, — покинута. */
const ORPHAN_MS = 2 * 60_000;

function isGiftNum(num) {
  return String(num || '').startsWith('G-');
}

function giftAdmin(env, d) {
  return !!env.ADMIN_KEY && d.key === env.ADMIN_KEY;
}

function uah(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+$)/g, ' ') + ' грн';
}

/** Операція реєстру. Не кидає ніколи: down — «не відповів», і що з
 *  цим робити, вирішує той, хто кличе. Повторювати безпечно: кожна
 *  операція з тим самим номером дає той самий підсумок. Виняток —
 *  часткове повернення з адмінки, його кличемо рівно раз. */
async function giftLedger(env, op, data, tries = 1) {
  if (!env.GIFTS) return { down: true, absent: true };
  let why = '';
  for (let i = 0; i < tries; i++) {
    try {
      const stub = env.GIFTS.get(env.GIFTS.idFromName('main'), { locationHint: 'eeur' });
      const res = await stub.fetch('https://gifts/', {
        method: 'POST',
        body: JSON.stringify({ ...data, op }),
        signal: AbortSignal.timeout(2500)
      });
      if (res.ok) return await res.json();
      why = 'код ' + res.status;
    } catch (e) {
      why = clip(e && e.message ? e.message : String(e || ''), 180);
    }
  }
  console.error('gift_ledger_down', { op, why });
  return { down: true };
}

const ASKS = new Map();
/** Лічильник за адресою: 20 запитів на хвилину. Той самий розмін,
 *  що й у tooOften: памʼять ізолята, а не сховище. */
function tooMany(kind, request) {
  const now = Date.now();
  const key = kind + ':' + (request.headers.get('CF-Connecting-IP') || '');
  if (ASKS.size > 2000) ASKS.clear();
  const live = (ASKS.get(key) || []).filter((t) => now - t < 60_000);
  if (live.length >= 20) return true;
  ASKS.set(key, [...live, now]);
  return false;
}

/* ---------- Гроші ---------- */

/** Виписка → чисті гривні за номером замовлення. Повернене повністю
 *  лишається тут нулем: «повернули» і «не видно» — різні речі. */
function moneyByNum(list) {
  const kop = {};
  for (const x of list || []) {
    const ref = String(x.reference || '');
    if (!ref || (x.status !== 'success' && x.status !== 'reversed')) continue;
    kop[ref] = (kop[ref] || 0) + netKop(x);
  }
  for (const ref of Object.keys(kop)) kop[ref] = Math.floor(kop[ref] / 100);
  return kop;
}

/** Чи підтверджує банк те, про що написав. Після повернення стан
 *  буває різним — головне, що воно там уже видно. */
function bankAgrees(inv, w) {
  if (w.status === 'reversed') return inv.status === 'reversed' || (inv.status === 'success' && refundedKop(inv) > 0);
  return inv.status === 'success' || inv.status === 'reversed';
}

/** Чисті гроші за номером у мить вебхука: own — цей рахунок зі слів
 *  банку, решта — з виписки. got — скільки вже знає реєстр.
 *  null — порахувати нема з чого.
 *
 *  Листи приходять у довільному порядку, і «success» може
 *  наздогнати нас уже після повернення, — тому рахуємо те, що
 *  банк каже ЗАРАЗ, а не те, що було в листі. */
async function moneyNow(env, own, got) {
  const seen = await monoStatement(env, 30, 3000).catch(() => ({ ok: false, list: [] }));
  /* Без виписки не видно інших рахунків. Якщо грошей уже більше,
     ніж приніс цей, — вони були, і забути їх означало б
     заблокувати оплачений сертифікат. */
  if (!seen.ok && got * 100 > (Number(own.amount) || 0)) return null;
  let total = netKop(own);
  for (const x of seen.list) {
    if (String(x.reference || '') !== String(own.reference)) continue;
    if (x.invoiceId !== own.invoiceId) {
      total += netKop(x);
      continue;
    }
    /* Повернення обидва джерела бачать із запізненням, тож правий
       той, хто назвав більше. Якщо рахунок каже «повернуто» без
       суми, її знає лише виписка. */
    const row = netKop(x);
    const vague = own.status === 'reversed' && own.finalAmount == null && !(own.cancelList || []).length;
    if (row < (Number(x.amount) || 0) && (vague || row < netKop(own))) total += row - netKop(own);
  }
  return Math.floor(total / 100);
}

/** Погасити рахунок. '' — мертвий, інакше стан, у якому гроші вже в
 *  дорозі, або '?' — банк не сказав. Видалення може не вдатись саме
 *  тому, що між двома запитами людина заплатила, — тоді перепитуємо. */
async function killInvoice(env, id) {
  const ask = async () => {
    const r = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(id), { method: 'GET' });
    // такого рахунку банк уже не знає — отже, і заплатити за ним не можна
    if (r.status === 400 || r.status === 404) return 'expired';
    return r.ok ? String(r.data.status || '?') : '?';
  };
  try {
    let state = await ask();
    if (state !== 'created' && state !== 'failure') return PAYING.includes(state) || state === '?' ? state : '';
    const gone = await monoCall(env, '/invoice/remove', { method: 'POST', body: JSON.stringify({ invoiceId: id }) });
    if (gone.ok) return '';
    state = await ask();
    if (PAYING.includes(state)) return state;
    return state === 'created' || state === '?' ? '?' : '';
  } catch (e) {
    return '?';
  }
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
async function openInvoice(env, bill, rev, strict) {
  let made;
  try {
    made = await monoInvoice(env, bill);
  } catch (e) {
    made = { ok: false, error: 'Monobank не відповів' };
  }
  if (!made.ok || rev == null) return made;
  const mark = await giftLedger(env, 'invoice', { orderNum: bill.num, invoiceId: made.invoiceId, rev }, 2);
  if (mark.ok || (mark.down && !strict)) return made;
  await killInvoice(env, made.invoiceId);
  return { ok: false, stale: !mark.down, error: mark.down ? GIFT_OFF : TRY_AGAIN };
}

/* ---------- Купівля ---------- */

function giftBill(cert, lang) {
  const en = (lang || cert.info.lang) === 'en';
  const fee = cert.kind === 'print'
    ? (en ? 'Printing' : 'Друк сертифіката')
    : (en ? 'Digital card processing' : 'Оформлення електронного сертифіката');
  const goods = cert.nominal + cert.fee;
  return {
    lines: [
      { id: 'GIFT-CARD', name: en ? 'Gift card' : 'Подарунковий сертифікат', size: '', price: cert.nominal, qty: 1 },
      { id: 'GIFT-FEE', name: fee, size: '', price: cert.fee, qty: 1 }
    ],
    goods, discount: 0, promoOff: 0, loyalty: 0, shipping: cert.shipping, total: goods + cert.shipping
  };
}

async function giftBuyNow(env, request, d) {
  const fail = (reason, error, more) => ({ ok: false, reason, error, ...more });
  if (!env.MONO_TOKEN) return fail('bank', 'Оплата зараз недоступна. Напишіть нам');
  if (tooMany('create', request)) return fail('often', 'Забагато спроб. Зачекайте хвилину.');

  const num = clip(d.orderNum, 40).trim();
  const ask = {
    orderNum: num, nominal: d.nominal, kind: d.kind, toName: d.toName, who: d.who, receiver: d.receiver,
    via: d.via, at: d.at, shipping: d.shipping, buyer: d.buyer, delivery: d.delivery, comment: d.comment, lang: d.lang
  };
  let row = await giftLedger(env, 'create', ask, 2);
  for (let i = 0; i < 3 && row.reason === 'busy'; i++) {
    // відповідь загубилась, і форму надіслали ще раз: старий рахунок гасимо
    const dead = row.invoice;
    const state = await killInvoice(env, dead);
    if (PAYING.includes(state)) return fail('bank', alreadyPaying(dead, state).error, { paidAlready: true });
    if (state) return fail('bank', BANK_SILENT);
    row = await giftLedger(env, 'create', { ...ask, dead }, 2);
  }
  if (row.down) return fail('off', GIFT_OFF);
  if (!row.ok) return row.reason === 'busy' ? fail('off', TRY_AGAIN) : fail(row.reason, row.error);

  const often = tooOften(num);
  if (often) return fail('often', often);

  const bill = giftBill(row.cert, d.lang);
  const made = await openInvoice(env, {
    ...bill, num, lang: d.lang, hook: new URL(request.url).origin + '/mono'
  }, row.rev, true);
  if (!made.ok) return fail(made.stale || made.error === GIFT_OFF ? 'off' : 'bank', made.error);

  try {
    await rememberMetaPurchase(env, request, {
      orderNum: num, to: row.cert.info.buyer.email, phone: row.cert.info.buyer.phone, meta: d.meta
    }, bill, made.invoiceId, 'pay-create');
  } catch (e) {
    console.error('meta_capi_context_failed', { message: clip(e && e.message ? e.message : String(e || ''), 180) });
  }
  return {
    ok: true, orderNum: num, invoiceId: made.invoiceId, pageUrl: made.pageUrl, amount: bill.total,
    nominal: row.cert.nominal, fee: row.cert.fee, shipping: row.cert.shipping
  };
}

/* ---------- Оплата сертифікатом ---------- */

/** Відмова реєстру → те, що почує сайт. */
function giftWhy(r) {
  const known = ['shape', 'missing', 'blocked', 'empty', 'num'].includes(r.reason);
  return known
    ? { reason: r.reason, left: r.left || 0, error: r.error }
    : { reason: 'off', left: 0, error: r.reason === 'bank' ? BANK_SILENT : r.reason ? TRY_AGAIN : GIFT_OFF };
}

/** Бронь за замовленням. Якщо грошей забракло, а їх тримають чужі
 *  неоплачені замовлення, — питаємо банк, чи не покинуті вони, і
 *  пробуємо ще раз. */
async function giftHold(env, ctx, ask, dead, list) {
  let r = {};
  let looked = false;
  for (let i = 0; i < 4; i++) {
    r = await giftLedger(env, 'hold', { ...ask, dead, who: 'pay' }, 2);
    if (r.reason === 'busy') {
      const state = await killInvoice(env, r.invoice);
      if (PAYING.includes(state)) return { ok: false, paying: state, invoice: r.invoice };
      if (state) return { ok: false, reason: 'bank' };
      dead = r.invoice;
      continue;
    }
    if (looked || !(r.others || []).length) break;
    looked = true;
    if (!(await giftFree(env, ctx, r.others, list))) break;
  }
  if (r.reason === 'empty' && (r.others || []).length) {
    r.error = 'Гроші цього сертифіката тримає інше замовлення, яке саме оплачують. Спробуйте за кілька хвилин';
  }
  return r;
}

async function giftFree(env, ctx, others, list) {
  const money = moneyByNum(list);
  let freed = false;
  for (const o of others) {
    if (money[o.orderNum] > 0) {
      // насправді оплачено, просто вебхук не дійшов
      await giftSettle(env, ctx, o.orderNum, money[o.orderNum], 'pay');
      continue;
    }
    if (o.invoice ? await killInvoice(env, o.invoice) : o.age < ORPHAN_MS) continue;
    const r = await giftLedger(env, 'release', { orderNum: o.orderNum, dead: o.invoice, rev: o.rev, who: 'pay' }, 2);
    if (r.ok && r.changed) freed = true;
  }
  return freed;
}

/** Скільки сертифікат закрив у цьому замовленні — без коду. */
function giftShare(book) {
  return { off: book.spend.amount - book.spend.returned, left: book.left };
}

/* ---------- Новини для магазину ---------- */

/** Сказати реєстру про гроші й, якщо щось змінилось, — магазину. */
async function giftSettle(env, ctx, num, got, who) {
  const r = await giftLedger(env, 'bank', { orderNum: num, got, who }, 3);
  if (r.event) ctx.waitUntil(giftAnnounce(env, num, r));
  return r;
}

/** Гроші з листа — у реєстр. bank — рахунок зі слів банку; якщо
 *  він листа ще не підтверджує або належить іншому замовленню,
 *  реєстр не чіпаємо: unsure. */
async function giftCredit(env, w, bank, book) {
  const ref = String(w.reference || '');
  if (String(bank.reference || '') !== ref) return { kind: '' };
  if (!bankAgrees(bank, w)) return { ...book, unsure: true };
  if (book.down || !book.kind) return book;
  const got = await moneyNow(env, { ...bank, invoiceId: w.invoiceId }, (book.cert || book.spend).got);
  if (got == null) return { ...book, unsure: true };
  const r = await giftLedger(env, 'bank', { orderNum: ref, got, who: 'bank' }, 2);
  return r.down ? { ...book, down: true } : r;
}

/** Вебхук про гроші, до «ok». gift — що сказав реєстр, bank — що
 *  сказав банк; undefined — сертифіката тут немає, і банк ще не
 *  питали. Банк чекає на відповідь, тому спроби дві й короткі. */
async function giftWebhook(env, w) {
  const ref = String(w.reference || '');
  if (!ref) return { gift: { kind: '' } };
  const buy = isGiftNum(ref);
  const ask = () => ownInvoice(env, clip(String(w.invoiceId || ''), 60), {
    pauses: [0, 500], ms: 2500, fits: (x) => bankAgrees(x, w)
  });
  const [book, early] = await Promise.all([
    giftLedger(env, 'order', { orderNum: ref }, buy ? 2 : 1),
    buy ? ask() : undefined
  ]);
  if (!buy && !book.kind) return { gift: book };
  const bank = buy ? early : await ask();
  if (bank === 'foreign') return { gift: { kind: '' }, bank };
  return { gift: bank ? await giftCredit(env, w, bank, book) : { ...book, unsure: true }, bank };
}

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

function giftAfterRefund(gift) {
  if (gift.cert && gift.cert.code) {
    return '\n🎁 Сертифікат ' + gift.cert.code + (gift.cert.state === 'blocked'
      ? ': заблоковано' + (gift.cert.note ? '. ' + gift.cert.note : '')
      : ': діє далі, на балансі ' + uah(gift.cert.left));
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
    '💳 ОПЛАЧЕНО ' + uah(c.got),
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
  if (i.comment) L.push('💬 ' + i.comment);
  if (c.note) L.push('⚠️ ' + c.note);
  const text = L.join('\n');
  return { text, entities: [{ type: 'code', offset: text.indexOf('Код: ') + 5, length: c.code.length }] };
}

async function giftTell(env, cert) {
  const { text, entities } = giftBornText(cert);
  const sent = await tgSure(env, text, entities);
  // не дійшло — скаже ще раз адмінка, коли запитає pay-map
  if (sent.ok) await giftLedger(env, 'told', { orderNum: cert.orderNum }, 2);
}

function giftCoveredText(num, hold) {
  return '🎁 СПЛАЧЕНО СЕРТИФІКАТОМ ' + uah(hold.amount) + '\nЗамовлення №' + num +
    '\nСертифікат ' + hold.code + ' · на балансі лишилось ' + uah(hold.left);
}

function giftNewsText(num, r, invoiceId) {
  const paid = '💳 ОПЛАЧЕНО ' + uah(r.got - r.before) + '\nЗамовлення №' + num +
    (invoiceId ? '\nРахунок ' + clip(invoiceId, 60) : '');
  if (r.kind === 'buy') {
    const c = r.cert;
    if (r.event === 'short') {
      return paid + '\n⚠️ Це менше за вартість сертифіката (' + uah(c.nominal + c.fee + c.shipping) + ') — код не створено';
    }
    if (r.event === 'extra') return paid + '\n⚠️ Сертифікат ' + c.code + ' уже був оплачений — перевірте, чи не заплатили двічі';
    return '⛔️ Сертифікат ' + c.code + ' заблоковано\nЗамовлення №' + num + '\n' + c.note;
  }
  const s = r.spend;
  if (r.event === 'spent') {
    return paid + '\n🎁 Сертифікат ' + s.code + ': −' + uah(s.amount - s.returned) + ' · на балансі лишилось ' + uah(r.left) +
      (r.again ? '\nℹ️ Рахунок оплатили в останню мить — гроші із сертифіката списано знову' : '') +
      (r.blocked ? '\n⚠️ Цей сертифікат заблоковано — перевірте, перш ніж надсилати' : '');
  }
  if (r.event === 'short') {
    return paid + '\n⚠️ Це менше за доплату (' + uah(s.due) + ') — замовлення із сертифікатом ' + s.code + ' сплачено не повністю';
  }
  if (r.event === 'extra') return paid + '\n⚠️ Доплату за цим замовленням уже отримано — перевірте, чи не заплатили двічі';
  if (r.event === 'lost') {
    return '🚨 ' + paid + '\nЦе доплата до сертифіката ' + s.code + ', але ' + uah(s.amount) +
      ' за цим замовленням уже не списані: на балансі ' + uah(r.left) +
      (r.blocked ? ', сертифікат заблоковано' : '') + '. Звʼяжіться з покупцем або поверніть доплату';
  }
  return paid; // plain: заплатили без сертифіката
}

async function giftAnnounce(env, num, r, invoiceId) {
  if (r.tell) return giftTell(env, r.cert);
  if (r.event) await tgSure(env, giftNewsText(clip(num, 40), r, invoiceId));
}

/* ---------- Адмінка ---------- */

async function giftSync(env, ctx, d, list) {
  if (!giftAdmin(env, d)) return null;
  const r = await giftLedger(env, 'sync', { map: moneyByNum(list) });
  if (r.down || !r.certs) return null;
  const news = [
    ...r.events.map((e) => giftAnnounce(env, (e.cert || e.spend).orderNum, e)),
    ...r.tells.map((c) => giftTell(env, c))
  ];
  if (news.length) ctx.waitUntil(Promise.allSettled(news));
  return { certs: r.certs, spends: r.spends };
}

/** Після повернення з адмінки. Виписка скаже про нього не одразу,
 *  тож нову чисту суму рахуємо самі: було мінус щойно повернуте. */
async function giftAfterCancel(env, ctx, list, row, invoiceId, back) {
  let ref = row ? String(row.reference || '') : '';
  let got = 0;
  if (row) {
    const kop = list
      .filter((x) => String(x.reference || '') === ref && (x.status === 'success' || x.status === 'reversed'))
      .reduce((n, x) => n + netKop(x), 0);
    got = Math.floor((kop - (back > 0 ? back * 100 : netKop(row))) / 100);
  } else {
    // платіж старший за виписку — питаємо про сам рахунок
    const was = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(invoiceId), { method: 'GET' })
      .catch(() => ({ data: {} }));
    ref = String(was.data.reference || '');
    const seen = (was.data.cancelList || []).length > 0 || was.data.status === 'reversed';
    const kop = netKop(was.data);
    got = Math.floor((seen ? kop : back > 0 ? kop - back * 100 : 0) / 100);
  }
  if (!ref) return;
  const r = await giftLedger(env, 'bank', { orderNum: ref, got: Math.max(0, got), who: 'admin' }, 3);
  if (isGiftNum(ref) && r.down) {
    ctx.waitUntil(tgSend(env, '🚨 Гроші за сертифікат №' + clip(ref, 40) +
      ' повернуто, але реєстр не відповів. Заблокуйте сертифікат в адмінці'));
  }
}

async function giftSetNow(env, d) {
  const op = String(d.op || '');
  if (!['back', 'apply', 'block', 'unblock'].includes(op)) return { ok: false, error: 'Невідома дія' };
  const num = clip(d.orderNum, 40).trim();
  const ask = { orderNum: num, amount: d.amount, code: d.code, want: d.want, note: d.note };

  /* Замовлення ще чекає оплати: спершу гасимо рахунок, інакше
     доплату внесуть за сертифікат, з якого вже нічого не списано. */
  if (op === 'back' || op === 'apply') {
    const book = await giftLedger(env, 'order', { orderNum: num }, 2);
    if (book.down) return book;
    if (book.spend && book.invoice && (book.spend.state === 'held' || (op === 'apply' && book.spend.state === 'back'))) {
      const state = await killInvoice(env, book.invoice);
      if (PAYING.includes(state)) return { ok: false, error: 'Покупець саме оплачує це замовлення. Зачекайте хвилину' };
      if (state) return { ok: false, error: BANK_SILENT };
      ask.dead = book.invoice;
    }
  }
  const r = await giftLedger(env, op, ask);
  if (r.down) return r;
  return r.ok
    ? { ok: true, cert: r.cert, ...(r.spend ? { spend: r.spend } : {}) }
    : { ok: false, error: r.reason === 'busy' ? TRY_AGAIN : r.error };
}


export default {
  async fetch(request, env, ctx) {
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
      if (!(await signedByMono(env, body, request.headers.get('X-Sign')))) {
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
           інакше збій тут уже ніхто не повторить. */
        const { gift, bank } = await giftWebhook(env, w);
        ctx.waitUntil(moneyNews(env, w, gift, bank).catch((e) => {
          console.error('mono_webhook_background_failed', {
            message: clip(e && e.message ? e.message : String(e || ''), 180)
          });
        }));
        /* Купівлю сертифіката не звірено або не записано — кажемо
           банкові «не прийняв», і він повторить за хвилину й за
           десять. Для решти замовлень реєстр не вирішальний: гроші
           там видно й без нього. */
        if (isGiftNum(w.reference) && (gift.unsure || (gift.down && bank !== 'foreign'))) {
          return new Response('retry', { status: 500 });
        }
      }
      // банк чекає лише «прийняв»
      return new Response('ok');
    }

    let d;
    try {
      d = await request.json();
    } catch (e) {
      return reply({ ok: false, error: 'Bad JSON' }, 400, cors);
    }

    const type = String(d.type || 'order');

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
      const res = await giftBuyNow(env, request, d);
      return reply(res, 200, cors);
    }

    if (type === 'gift-check') {
      if (tooMany('check', request)) {
        return reply({ ok: false, error: 'Забагато спроб. Зачекайте хвилину.' }, 429, cors);
      }
      const r = await giftLedger(env, 'look', { code: d.code }, 2);
      if (r.down) return reply({ ok: false, error: GIFT_OFF }, 200, cors);
      return reply(r.ok
        ? { ok: true, valid: true, code: r.code, nominal: r.nominal, left: r.left + r.held }
        : { ok: true, valid: false, reason: r.reason, error: r.error }, 200, cors);
    }

    if (type === 'gift-list' || type === 'gift-set') {
      /* На відміну від решти службових запитів, без заданого
         ADMIN_KEY тут зачинено: за цими дверима самі коди. */
      if (!giftAdmin(env, d)) {
        return reply({
          ok: false,
          error: env.ADMIN_KEY
            ? 'Невірний ключ адміністратора (ADMIN_KEY)'
            : 'Сертифікати відкриваються лише з ключем: задайте у воркері ADMIN_KEY (Settings → Variables and Secrets)'
        }, 403, cors);
      }
      const r = type === 'gift-list' ? await giftLedger(env, 'list', {}, 2) : await giftSetNow(env, d);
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
           замовлення вгадується, а код — це гроші. */
        const buy = isGiftNum(want);
        let book = await giftLedger(env, 'order', { orderNum: want });
        if (book.spend && book.spend.due === 0 && book.spend.state === 'spent') {
          // сертифікат закрив усе — банк про це замовлення не знає
          return reply({ ok: true, paid: true, refunded: false, amount: 0, gift: giftShare(book) }, 200, cors);
        }

        const seen = await monoStatement(env, 30);
        if (!seen.ok) {
          // банк мовчить, але реєстр уже бачив ці гроші
          if (book.cert && book.cert.state === 'active') {
            return reply({ ok: true, paid: true, refunded: false, amount: book.cert.got, buy }, 200, cors);
          }
          return reply({ ok: false, error: seen.error }, 200, cors);
        }

        let paid = 0;
        let back = 0;
        let latestPaid = null;
        for (const x of seen.list) {
          if (String(x.reference || '') !== want || x.status !== 'success') continue;
          if (!latestPaid) latestPaid = x;
          paid += Number(x.amount) || 0;
          back += (x.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
        }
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
        /* Другий шлях активації: вебхук міг не дійти. */
        if (paid > 0 && book.kind) {
          const now = await giftSettle(env, ctx, want, Math.floor((paid - back) / 100), 'thanks');
          if (now.kind) book = now;
        }
        const net = paid - back > 0;
        const covered = book.spend ? book.spend.state !== 'held' || !net : book.cert ? book.cert.state !== 'waiting' : true;
        return reply({
          ok: true,
          paid: net && covered,
          refunded: paid - back <= 0 && (paid > 0 || (!!book.spend && book.spend.returned > 0)),
          amount: Math.round((paid - back) / 100),
          ...(book.spend && book.spend.state === 'spent' ? { gift: giftShare(book) } : {}),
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
            const back = (x.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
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
        if (!r.ok) return reply({ ok: false, error: r.error }, 200, cors);
        const map = {};
        for (const x of r.list) {
          if (x.status !== 'success') continue;
          const ref = String(x.reference || '');
          if (!ref) continue;
          const back = (x.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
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
        const byRef = {};
        for (const x of r.list) {
          if (x.status !== 'success') continue;
          const ref = String(x.reference || '');
          if (!ref) continue;
          const back = (x.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
          const left = (Number(x.amount) || 0) - back;
          if (left <= 0) continue;
          (byRef[ref] ||= []).push({
            invoiceId: x.invoiceId,
            amount: Math.round(left / 100),
            at: x.date || '',
            card: x.maskedPan || ''
          });
        }
        const doubles = {};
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
           нічого не можна. Тому дивимось у виписку самі: там видно
           і суму платежу, і все, що вже повернуто. */
        const seen = await monoStatement(env, 30);
        const row = seen.list.find((x) => x.invoiceId === inv);
        if (row) {
          const done = (row.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
          const left = (Number(row.amount) || 0) - done;
          if (left <= 0) {
            return reply({
              ok: false,
              error: 'За цим рахунком уже повернуто все (' + Math.round(done / 100) + ' грн). Повертати більше нічого.'
            }, 200, cors);
          }
          const want = Math.max(0, Math.round(Number(d.amount) || 0)) * 100;
          if (want > left) {
            return reply({
              ok: false,
              error: 'Повернути можна не більше ніж ' + Math.round(left / 100) + ' грн — решту вже повернули.'
            }, 200, cors);
          }
        }

        /* Часткове повернення вимагає валюти поруч із сумою:
           без ccy банк вважає запит хибним. Повне — це просто
           рахунок без суми. */
        const back = Math.max(0, Math.round(Number(d.amount) || 0));
        const body = back > 0 ? { invoiceId: inv, amount: back * 100, ccy: 980 } : { invoiceId: inv };
        const r = await monoCall(env, '/invoice/cancel', { method: 'POST', body: JSON.stringify(body) });
        if (!r.ok) {
          return reply({ ok: false, error: r.data.errText || 'Monobank відмовив у поверненні' }, 200, cors);
        }
        /* Повернули гроші за сертифікат — код більше не гроші.
           Не чекаємо вебхука: за ці секунди ним можна заплатити. */
        if (r.data.status !== 'failure') await giftAfterCancel(env, ctx, seen.list, row, inv, back);
        return reply({ ok: true, status: r.data.status || '', at: r.data.modifiedDate || '' }, 200, cors);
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
      // на купівлю сертифіката інший сертифікат не діє
      const wantsGift = !isBuy && !!String(d.gift || '').trim();
      /* Просили сертифікат — кожна відмова про це каже. Інакше сайт
         не відрізнив би її від старого воркера, який про
         сертифікати не чув. */
      const refuse = (body, status = 200) => reply({
        ok: false,
        ...(wantsGift && !body.paidAlready ? { giftError: true, reason: 'off', left: 0 } : {}),
        ...body
      }, status, cors);
      const paidBy = (h) => reply({
        ok: true, paid: true, amount: 0, invoiceId: '', pageUrl: '',
        gift: { code: h.code, off: h.amount, left: h.left },
        email: { ok: false, skipped: true, error: '' }
      }, 200, cors);
      if (wantsGift && !num) return refuse({ reason: 'num', error: 'Немає номера замовлення' }, 400);

      // для сертифіката обрив звʼязку — така сама відмова зі словами
      const silent = (e) => {
        if (!isBuy && !wantsGift) throw e;
        return { ok: false, list: [], error: 'Не вдалося порахувати замовлення. Спробуйте за хвилину' };
      };
      const [seen, own] = await Promise.all([
        num ? monoStatement(env, 30).catch(silent) : { ok: true, list: [] },
        num ? giftLedger(env, 'order', { orderNum: num }, isBuy || wantsGift ? 2 : 1) : { kind: '' }
      ]);
      const book = own.spend || null;

      if ((isBuy || wantsGift) && own.down) return refuse({ reason: 'off', error: GIFT_OFF });
      if (isBuy && !own.cert) {
        return refuse({ reason: 'missing', error: 'Замовлення №' + num + ' не знайдено. Оформіть сертифікат ще раз.' });
      }
      /* Сертифікат уже закрив усе. Відповідь могла загубитись
         дорогою — тоді повтор мусить почути те саме, а не
         списати вдруге. */
      if (book && book.state === 'spent' && book.due === 0) {
        if (!wantsGift) {
          return refuse({
            paidAlready: true, status: 'success', amount: 0,
            error: 'Замовлення №' + num + ' уже сплачено сертифікатом. Рахунок не потрібен.'
          });
        }
        const same = await giftLedger(env, 'hold', { orderNum: num, code: d.gift, want: 0 }, 2);
        if (same.ok) return paidBy(same);
        return refuse(giftWhy(same));
      }

      if (num) {
        const paid = seen.list.find((x) => {
          if (String(x.reference || '') !== num || x.status !== 'success') return false;
          const back = (x.cancelList || []).reduce((n, c) => n + (Number(c.amount) || 0), 0);
          // повернене грошима магазину вже не є — за таке замовлення можна платити знову
          return (Number(x.amount) || 0) - back > 0;
        });
        if (paid) {
          // вебхук міг не дійти — заодно кажемо реєстру про гроші
          if (own.kind) await giftSettle(env, ctx, num, moneyByNum(seen.list)[num], 'pay');
          return refuse({
            paidAlready: true,
            status: 'success',
            invoiceId: paid.invoiceId,
            amount: Math.round((Number(paid.amount) || 0) / 100),
            error: 'Замовлення №' + num + ' уже оплачене (' +
              Math.round((Number(paid.amount) || 0) / 100) + ' грн, рахунок ' + paid.invoiceId +
              '). Новий рахунок не виставлено.'
          });
        }
      }
      /* Виписка сягає 30 днів, реєстр памʼятає довше. */
      if (isBuy && own.cert.state === 'blocked') {
        return refuse({ reason: 'blocked', error: 'Це замовлення закрито. Напишіть нам — розберемось.' });
      }
      if ((isBuy && own.cert.state !== 'waiting') || (book && book.state === 'spent' && book.got >= book.due)) {
        return refuse({
          paidAlready: true, status: 'success', error: 'Замовлення №' + num + ' уже оплачене. Новий рахунок не виставлено.'
        });
      }

      /* Новий рахунок скасовує старий. Без цього в замовлення
         веде два живі посилання — те, що покупець відкрив на
         сайті, і те, що менеджер надіслав листом, — і заплатити
         можна за обома. Саме так 14.08.2026 гроші пройшли за
         посиланням, про яке адмінка вже не знала: чек є, а
         замовлення значиться неоплаченим.

         Спершу питаємо стан: якщо старий рахунок уже оплачено,
         нового не буде — інакше з людини візьмуть двічі. */
      let dead = '';
      if (own.invoice) {
        const state = await killInvoice(env, own.invoice);
        if (PAYING.includes(state)) return refuse(alreadyPaying(own.invoice, state));
        if (state) return refuse({ reason: 'off', error: BANK_SILENT });
        dead = own.invoice;
      }

      const older = [
        clip(d.previousInvoiceId, 60),
        ...(Array.isArray(d.previousInvoiceIds) ? d.previousInvoiceIds.slice(0, 10).map((x) => clip(x, 60)) : [])
      ].filter(Boolean);

      for (const previous of [...new Set(older)].filter((x) => x !== dead)) {
        const was = await monoCall(env, '/invoice/status?invoiceId=' + encodeURIComponent(previous), { method: 'GET' });
        const state = (was.data && was.data.status) || '';
        if (state === 'success' || state === 'hold' || state === 'processing') {
          return refuse(alreadyPaying(previous, state));
        }
        // не оплачений — глушимо, щоб лишилось рівно одне посилання
        await monoCall(env, '/invoice/remove', { method: 'POST', body: JSON.stringify({ invoiceId: previous }) });
      }

      /* Скільки разів поспіль можна просити рахунок. Стоїть саме
         тут, після всіх перевірок: відмовляти тому, за кого вже
         заплатили, немає сенсу. */
      const often = tooOften(num);
      if (often) return refuse({ error: often, ...(isBuy ? { reason: 'often' } : {}) }, 429);

      /* Рахунок для покупця. Ціни бере з каталогу сам воркер —
         від сайту приймається лише перелік товарів. */

      /* Посилання з адмінки — на суму ЗАМОВЛЕННЯ. Рахувати знижку
         заново не можна: рівня без токена покупця не видно, а код
         міг закінчитись, і людина дістала б рахунок більший за
         обіцяний. Віримо лише справжньому ключу: без заданого
         ADMIN_KEY сюди потрапляє будь-хто. */
      const fromAdmin = type === 'pay-link' && !!env.ADMIN_KEY && d.key === env.ADMIN_KEY;
      const agreed = fromAdmin && Number.isFinite(d.discount) && d.discount >= 0 ? Math.round(d.discount) : null;
      const bill = isBuy ? giftBill(own.cert, d.lang) : await priceOrder(d, clip(d.idToken, 4000), agreed).catch(silent);
      if (bill.error) return refuse({ error: bill.error }, 400);

      /* Сертифікат — це оплата, а не знижка: він закриває те, що
         лишилось після промокоду й рівня, і доставки не чіпає.
         total у priceOrder не буває меншим за гривню, тож доплату
         рахуємо з його складових самі. */
      let total = bill.total;
      let hold = null;
      let rev;
      if (wantsGift) {
        hold = await giftHold(env, ctx, {
          orderNum: num, code: d.gift, want: bill.goods - bill.discount, shipping: bill.shipping
        }, dead, seen.list);
        if (!hold.ok) return refuse(hold.paying ? alreadyPaying(hold.invoice, hold.paying) : giftWhy(hold));
      } else if (book && book.state === 'spent') {
        // списано менеджером, лишилась доплата; коду в запиті немає — немає й у відповіді
        hold = { state: 'spent', code: '', amount: book.amount - book.returned, due: book.due, got: book.got, left: own.left, rev: own.rev };
      } else if (book) {
        /* Те саме замовлення, але вже без сертифіката: бронь
           вертається на код, а реєстр памʼятає повну ціну, щоб
           ці гроші не сплутати з доплатою. */
        const free = await giftLedger(env, 'release', { orderNum: num, dead, rev: own.rev, plain: total, who: 'pay' }, 2);
        if (!free.ok && !free.down) return refuse({ reason: 'off', error: TRY_AGAIN });
        rev = free.rev;
      }
      if (isBuy) rev = own.rev;
      if (hold) {
        rev = hold.rev;
        if (hold.due === 0) {
          if (hold.changed) ctx.waitUntil(tgSend(env, giftCoveredText(num, hold)));
          return paidBy(hold);
        }
        if (hold.state === 'spent') {
          if (hold.got >= hold.due) {
            return refuse({ paidAlready: true, status: 'success', error: 'Замовлення №' + num + ' уже оплачене. Новий рахунок не виставлено.' });
          }
          total = Math.max(0, bill.goods - bill.discount - hold.amount) + bill.shipping;
          if (total === 0) return refuse({ reason: 'num', error: 'Кошик змінився. Оформіть нове замовлення.' });
        } else {
          total = hold.due;
        }
      }

      const made = await openInvoice(env, {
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
      if (!made.ok) {
        // рахунку немає — тримати гроші на сертифікаті немає за що
        if (hold && hold.state === 'held' && !made.stale) {
          await giftLedger(env, 'release', { orderNum: num, rev, who: 'pay' }, 2);
        }
        return refuse({ error: made.error, ...(isBuy ? { reason: 'bank' } : {}) });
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

    const to = String(d.to || '').trim();
    const wantsMail = !!to;

    const [mail, tg] = await Promise.all([
      wantsMail
        ? (EMAIL_RE.test(to)
            ? sendMail(
                env, to,
                (d.lang === 'en' ? 'Order No. ' : 'Замовлення №') + clip(d.orderNum, 40) + ' — REYTER',
                letterHTML(d),
                env.MAIL_BCC
              )
            : Promise.resolve({ ok: false, error: 'Некоректний email отримувача' }))
        : Promise.resolve({ ok: false, skipped: true, error: 'Покупець не вказав email' }),
      // silent — перевірка листа з адмінки: у Telegram не шумимо
      d.silent === true
        ? Promise.resolve({ ok: false, sent: 0, total: 0, skipped: true, error: '' })
        : tgSend(env, orderText(d))
    ]);

    // ok = хоч один канал спрацював; сайт розбирає деталі й за
    // потреби вмикає резервні способи
    return reply({
      ok: mail.ok || tg.ok,
      email: mail,
      telegram: tg,
      id: mail.id
    }, 200, cors);
  }
};
