// Symbol.for lets the worker package resolve the same token without importing the api
export const DB = Symbol.for('trackport.db');
export const REDIS = Symbol.for('trackport.redis');
