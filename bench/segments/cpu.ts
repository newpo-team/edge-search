/**
 * CPU time per query class and mode from Workers analytics (GraphQL `workersInvocationsAdaptive`), using the time
 * windows bench/segments/run.ts recorded. Needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, ES_BENCH_WORKER (script).
 *
 *   npx tsx bench/segments/cpu.ts bench/results/segments/<label>.json
 */
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2]!;
const res = JSON.parse(readFileSync(file, 'utf8')) as {
  windows: Array<{ kind: string; mode: string; from: number; to: number }>;
  cpu?: unknown;
};
const token = process.env.CLOUDFLARE_API_TOKEN!;
const account = process.env.CLOUDFLARE_ACCOUNT_ID!;
const script = process.env.ES_BENCH_WORKER ?? 'es-bench-segments';
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
const out: Array<Record<string, unknown>> = [];
for (const w of res.windows) {
  // whole minutes inside the window (analytics are bucketed by minute; the runner pauses between windows)
  const query = `query{viewer{accounts(filter:{accountTag:"${account}"}){workersInvocationsAdaptive(limit:10,filter:{scriptName:"${script}",status:"success",datetime_geq:"${iso(w.from - 5000)}",datetime_leq:"${iso(w.to + 5000)}"}){sum{requests}quantiles{cpuTimeP50 cpuTimeP90 cpuTimeP99}}}}}`;
  const r = (await (
    await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    })
  ).json()) as {
    data: {
      viewer: {
        accounts: Array<{
          workersInvocationsAdaptive: Array<{ sum: { requests: number }; quantiles: Record<string, number> }>;
        }>;
      };
    };
  };
  const x = r.data.viewer.accounts[0]!.workersInvocationsAdaptive[0];
  const row = {
    kind: w.kind,
    mode: w.mode,
    requests: x?.sum.requests ?? 0,
    cpuP50ms: (x?.quantiles.cpuTimeP50 ?? 0) / 1000,
    cpuP90ms: (x?.quantiles.cpuTimeP90 ?? 0) / 1000,
    cpuP99ms: (x?.quantiles.cpuTimeP99 ?? 0) / 1000,
  };
  out.push(row);
  console.log(
    `| ${row.kind} | ${row.mode} | ${row.requests} | ${row.cpuP50ms.toFixed(1)} | ${row.cpuP90ms.toFixed(1)} | ${row.cpuP99ms.toFixed(1)} |`,
  );
}
res.cpu = out;
writeFileSync(file, JSON.stringify(res, null, 1));
