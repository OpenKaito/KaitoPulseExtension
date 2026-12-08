import { zip } from 'wxt';

const args = process.argv.slice(2);
let mode;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--mode' && args[i + 1]) mode = args[++i];
  else throw new Error(`scripts/zip.mjs: unsupported argument ${args[i]}`);
}

const identity = process.env.UNPINNED_EXTENSION_ID ? 'nokey' : 'pinned';

await zip({
  mode,
  outDirTemplate: `zip/${identity}/{{browser}}-mv{{manifestVersion}}{{modeSuffix}}`,
});
process.exit(0);
