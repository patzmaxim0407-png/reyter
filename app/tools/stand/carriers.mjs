/* Готові відповіді Нової Пошти: два міста, по кілька відділень і
   сталий тариф. Ціна з копійками навмисно — сайт округлює її вгору,
   тож 93,4 на екрані стає 94. */
export const NP_COST = 93.4;
/** Стільки за доставку покаже й візьме сайт. */
export const NP_PRICE = Math.ceil(NP_COST);

const CITIES = [
  { ref: 'stand-lviv', name: 'Львів', area: 'Львівська' },
  { ref: 'stand-kyiv', name: 'Київ', area: 'Київська' }
];
const POINTS = [
  { n: 1, kind: 'Branch', text: 'Відділення №1: вул. Городоцька, 359' },
  { n: 5, kind: 'Branch', text: 'Відділення №5: вул. Данилишина, 6' },
  { n: 2101, kind: 'Postomat', text: 'Поштомат №2101: вул. Наукова, 7а' }
];

/** Відповідь api.novaposhta.ua; невідомий метод — null. */
export function novaPoshta(body) {
  const p = body.methodProperties || {};
  const has = (text, q) => text.toLowerCase().includes(String(q || '').trim().toLowerCase());
  const done = (data) => ({ success: true, data, errors: [], warnings: [] });

  switch (body.calledMethod) {
    case 'searchSettlements':
      return done([{
        Addresses: CITIES.filter((c) => has(c.name, p.CityName)).map((c) => ({
          DeliveryCity: c.ref, MainDescription: c.name, Present: `м. ${c.name}, ${c.area} обл.`, Area: c.area, Warehouses: POINTS.length
        }))
      }]);
    case 'getWarehouses':
      return done(POINTS.filter((x) => has(x.text, p.FindByString)).map((x) => ({
        Ref: `${p.CityRef}-${x.n}`, Number: String(x.n), CategoryOfWarehouse: x.kind, Description: x.text, ShortAddress: x.text, WarehouseStatus: 'Working'
      })));
    case 'getDocumentPrice':
      return done([{ Cost: NP_COST, AssessedCost: Number(p.Cost) || 0 }]);
    default:
      return null;
  }
}
