import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "../../db/schema";
import { systemClock } from "../../src/worker/core/clock";
import { correctSpringFee, reviewSpringFees } from "./spring-fees";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL explicitly.");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });
try {
  const args = process.argv.slice(2);
  if (!args.length) console.table(await reviewSpringFees(db));
  else if (args.length === 6 && args[0] === "--confirm") {
    const [, feeId, memberId, year, actorId, evidence] = args;
    await correctSpringFee(db, systemClock, {
      feeId,
      memberId,
      year: Number(year),
      actorId,
      evidence,
    });
    console.log("Corrected fee", feeId);
  } else
    throw new Error(
      "Expected no arguments or --confirm feeId memberId springCalendarYear adminId evidenceRef",
    );
} finally {
  await pool.end();
}
