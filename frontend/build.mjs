import { build } from 'esbuild';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontend = fileURLToPath(new URL('.', import.meta.url));
const dashboard = '../src/werender/dashboard';
const outdir = `${dashboard}/assets`;
const assets = join(frontend, outdir);

const { outputFiles } = await build({
    absWorkingDir: frontend,
    entryPoints: {
        'app.bundle': `${dashboard}/app.js`,
        vendor: 'vendor.css',
    },
    inject: ['./react-globals.mjs'],
    loader: { '.js': 'jsx', '.woff': 'file', '.woff2': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
    bundle: true,
    minify: true,
    legalComments: 'eof',
    platform: 'browser',
    target: 'es2020',
    assetNames: '[name]',
    outdir,
    write: false,
});

const generated = new Map(outputFiles.map(file => [basename(file.path), Buffer.from(file.contents)]));
for (const name of ['bootstrap', 'bootstrap-icons', 'react', 'react-dom', 'scheduler']) {
    const filename = name === 'bootstrap-icons' ? 'LICENSE.md' : 'LICENSE';
    generated.set(`LICENSE-${name}.txt`, await readFile(join(frontend, 'node_modules', name, filename)));
}

if (process.argv.includes('--check')) {
    const existing = new Set(await readdir(assets));
    const differences = [];
    for (const [name, content] of generated) {
        if (!existing.delete(name) || !content.equals(await readFile(join(assets, name)))) {
            differences.push(name);
        }
    }
    differences.push(...existing);
    if (differences.length) {
        console.error(`Dashboard assets differ: ${differences.sort().join(', ')}`);
        console.error('Run npm --prefix frontend run build and commit the generated changes.');
        process.exitCode = 1;
    }
} else {
    await mkdir(assets, { recursive: true });
    for (const [name, content] of generated) {
        await writeFile(join(assets, name), content);
    }
}
