/* Вхід воркера. worker.js лишається без жодного import: його тести
   вантажать копію файла через data:-адресу, а звідти сусідній
   модуль не дістати. Тому реєстр приєднується тут. */
export { default } from './worker.js';
export { GiftLedger } from './gifts.js';
