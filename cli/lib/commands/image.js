/**
 * quox image generate "<prompt>" [--out file] [--provider gemini|openai] [--aspect-ratio 16:9] [--count n]
 *
 * CLI verb first for image generation. It runs the SAME governed tool the chat uses (gemini_image_generate via
 * POST /api/v1/tools/execute), so the provider fallback, the receipt/witnessing and the plain all-fail message are
 * the collector's, not re-implemented here. Providers tried: Gemini, then OpenAI, using only what the org already
 * connected (`quox provider list`). Nothing here adds a provider or a key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { printSuccess } from '../core/output.js';
import { executeGovernedTool } from './tool.js';

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function registerImageCommands(program, ctx) {
  const { client, auth } = ctx;
  const image = program.command('image').description('Generate images with the providers your org has connected');

  image
    .command('generate')
    .description('Generate an image from a prompt (tries Gemini, then OpenAI; says which made it)')
    .argument('<prompt>', 'what to draw')
    .option('--out <file>', 'where to save the image (default ./quox-image-<time>.png)')
    .option('--provider <name>', 'use only this provider: gemini or openai (no fall-through)')
    .option('--aspect-ratio <ratio>', 'e.g. 16:9 for a hero, 1:1 for social, 9:16 for stories')
    .option('--count <n>', 'how many images (1-4)', '1')
    .action(async (prompt, options) => {
      const input = { prompt };
      if (options.provider) input.provider = options.provider;
      if (options.aspectRatio) input.aspect_ratio = options.aspectRatio;
      const n = Number(options.count);
      if (n > 1) input.number_of_images = Math.min(n, 4);

      const data = await executeGovernedTool({ client, auth, program }, 'gemini_image_generate', input, { reason: 'quox image generate' });
      const r = (data && data.result && typeof data.result === 'object') ? data.result : (data || {});
      const failed = (data && data.success === false) || r.success === false;

      if (program.opts().output === 'json') {
        // Never dump base64 into a terminal or a pipe: report where the files went.
        const out = failed ? r : { ...r, images: undefined };
        if (!failed) out.files = saveImages(r.images, options.out);
        console.log(JSON.stringify({ ...out, ...(failed && !r.error && data.error ? { error: data.error } : {}) }, null, 2));
        if (failed) process.exitCode = 1;
        return;
      }
      if (failed) {
        console.error(r.error || data.error || 'Image generation failed.');
        process.exitCode = 1;
        return;
      }
      const files = saveImages(r.images, options.out);
      printSuccess(`Made by ${r.provider_used || 'gemini'}${r.model_used ? ` (${r.model_used})` : ''}: ${files.join(', ')}`);
      if (r.note) console.log(r.note);
    });
}

function saveImages(images, out) {
  const list = Array.isArray(images) ? images : [];
  const stamp = Date.now();
  return list.map((img, i) => {
    const ext = EXT[img.mime_type] || 'png';
    let file = out || `quox-image-${stamp}.${ext}`;
    if (list.length > 1) { const p = path.parse(file); file = path.join(p.dir, `${p.name}-${i + 1}${p.ext || `.${ext}`}`); }
    fs.writeFileSync(file, Buffer.from(img.base64, 'base64'));
    return file;
  });
}
