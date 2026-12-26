import { Judge0Adapter } from './judge0Adapter.js';

// Judge0 (open source) is the one and only code executor. Services depend on executeMany() / healthy, not on HTTP details.
let instance;
export const getExecutor = () => (instance ??= new Judge0Adapter());
