import { openDatabase } from "./database";
import { loadEnv } from "./env";

const env = loadEnv();
const { client } = await openDatabase(env);
client.close();
console.info(`[sync] migrations applied to ${env.DATABASE_URL}`);
