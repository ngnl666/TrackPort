// 用 Symbol.for，讓 worker 套件不必 import api 也能拿到同一個 token
export const DB = Symbol.for('trackport.db');
export const REDIS = Symbol.for('trackport.redis');
