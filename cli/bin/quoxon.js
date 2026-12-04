#!/usr/bin/env node
import '../lib/core/prodEnv.js'; // first: production React unless NODE_ENV is set (before anything loads React)
{
  const { reexecWithProfileTrust } = await import('../lib/core/profileTrust.js');
  const code = reexecWithProfileTrust(process.argv.slice(2), process.env);
  if (code !== null) process.exit(code);
}
const { main } = await import('../lib/quoxon/main.js');

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
