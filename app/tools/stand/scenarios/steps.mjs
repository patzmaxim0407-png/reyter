/* Кроки, спільні для сценаріїв: те, що робить кожен покупець. */
import { NP_PRICE } from '../carriers.mjs';

export const BUYER = { name: 'Тест Стендовий', phone: '+380671112233', email: 'buyer@example.com' };

/** Картка товару → кошик → сторінка оформлення. */
export async function putInCart(s, product = s.product) {
  const { page } = s;
  await page.open('/p/' + product.id);
  await page.click('Додати в кошик');
  await page.click('Перейти в кошик');
  await page.click('Оформити замовлення');
  await page.waitUrl('/checkout');
}

/** Контакти й відділення Нової Пошти у Львові. */
export async function fillCheckout(s, { buyer = BUYER, promo = '', shipNow = true } = {}) {
  const { page } = s;
  await page.fill('#coName', buyer.name);
  await page.fill('#coPhone', buyer.phone);
  await page.fill('#coEmail', buyer.email);
  // хто вже купував, бачить збережену адресу — вписуємо нову
  if (await page.has('Інша адреса')) await page.click('Інша адреса');
  await page.pick('#coCity', 'Льв', 'Львів');
  await page.pick('#coBranch', '', 'Відділення №1');
  // вибір «хто платить» зʼявляється разом із ціною
  await page.waitText(NP_PRICE + ' грн');
  await page.click(shipNow ? 'Оплачу разом із замовленням' : 'Оплачу у відділенні при отриманні');
  if (promo) {
    await page.fill('.promo input', promo);
    await page.click('Застосувати');
    await page.waitText('застосовано');
    // знижка міняє оголошену вартість — ціну доставки питають наново
    await page.waitText(NP_PRICE + ' грн');
  }
}

/** «Онлайн оплата» → сторінка банку. Повертає рахунок. */
export async function goToBank(s, button = 'Онлайн оплата') {
  await s.page.click(button);
  await s.page.waitUrl(s.bank.url);
  return s.bank.invoice((await s.page.url()).split('/').pop());
}
