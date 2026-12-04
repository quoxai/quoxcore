/**
 * `quox blog draft submit|list|show|mark-published` (BLOG-DRAFT).
 *
 * Submit saves the draft as a NotesQ note in the blog-drafts collection and files a hand-off to
 * the blog publisher (a line in the publisher's slot plus an inbox item). It NEVER publishes:
 * publishing is the publisher's governed pipeline after the owner's yes. `mark-published` is the
 * publisher-side verb that records the URL and tells the originating conversation/objective.
 */

import { readFileSync } from 'fs';
import { formatOutput, formatDetail, printSuccess, printInfo } from '../core/output.js';
import { line as glyphLine, printEvent } from '../core/quoxglyph.js';
import { resolveEndpoint } from '../api/endpoints.js';

const isJson = (program) => program.opts().output === 'json';
const printJson = (d) => console.log(JSON.stringify(d, null, 2));

async function readBody(options, ctx) {
  if (options.file) return readFileSync(options.file, 'utf-8');
  if (options.stdin) {
    const input = ctx.stdin || process.stdin;
    let buf = '';
    for await (const chunk of input) buf += chunk;
    return buf;
  }
  return null;
}

export function registerBlogCommands(program, ctx) {
  const { client, auth } = ctx;
  const blog = program.command('blog').description('Blog: hand drafts to the blog publisher (never publishes)');
  const draft = blog.command('draft').description('Blog drafts: saved as revisioned NotesQ notes in the blog-drafts collection');

  draft
    .command('submit')
    .description('Save a draft and hand it to the blog publisher (slot + inbox). Does NOT publish.')
    .requiredOption('--title <title>', 'post title')
    .option('--file <path>', 'read the post markdown from a file')
    .option('--stdin', 'read the post markdown from stdin')
    .option('--hero <image>', 'hero image path or URL')
    .option('--tag <tag...>', 'tag (repeatable)')
    .option('--conversation <id>', 'originating conversation id (so its publication is reported back)')
    .option('--objective <id>', 'originating objective id')
    .action(async (options) => {
      auth.requireAuth();
      const markdown = await readBody(options, ctx);
      if (markdown === null) throw new Error('give the post body with --file <path> or --stdin');
      if (!markdown.trim()) throw new Error('the draft body is empty; nothing to submit');
      const body = { title: options.title, markdown };
      if (options.hero) body.hero = options.hero;
      if (options.tag && options.tag.length) body.tags = options.tag;
      if (options.conversation) body.conversation_id = options.conversation;
      if (options.objective) body.objective_id = options.objective;
      const ep = resolveEndpoint('blog.drafts.submit');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJson(program)) return printJson(data);
      printEvent(glyphLine('quox', `blog draft submit "${options.title}"`, `note ${data.note_id}`));
      printSuccess(`Draft saved as note ${data.note_id} and handed to the publisher slot ${data.slot} (hand-off ${data.handoff_id}).`);
      if (data.link) console.log(`link: ${data.link}`);
      printInfo('Not published: nothing goes live until the publisher publishes after the owner approves.');
    });

  draft
    .command('list')
    .description('List blog drafts')
    .option('--status <status>', 'draft | published')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('blog.drafts.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.status ? { status: options.status } : {} });
      if (isJson(program)) return printJson(data);
      const rows = (data.drafts || []).map((d) => ({ id: d.id, title: d.title, status: d.status, url: d.url || '', updated: d.updated || '' }));
      if (!rows.length) return printInfo('No blog drafts.');
      formatOutput({ columns: ['id', 'title', 'status', 'url', 'updated'], rows });
    });

  draft
    .command('show')
    .description('Show one blog draft (body and hand-off facts)')
    .argument('<id>', 'draft (note) id')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('blog.drafts.get', { id });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson(program)) return printJson(data);
      const d = data.draft || {};
      const { markdown, ...facts } = d;
      formatDetail(facts);
      console.log('');
      console.log(markdown || '');
    });

  draft
    .command('mark-published')
    .description('Publisher side: record the published URL and tell the originating conversation/objective')
    .argument('<id>', 'draft (note) id')
    .requiredOption('--url <url>', 'the published https URL')
    .action(async (id, options) => {
      auth.requireAuth();
      if (!/^https:\/\//i.test(options.url)) throw new Error('--url must be an https URL');
      const ep = resolveEndpoint('blog.drafts.published', { id });
      const data = await client.post(ep.path, { service: ep.service, body: { url: options.url } });
      if (isJson(program)) return printJson(data);
      printSuccess(data.already ? `Draft ${id} was already marked published at ${data.url}.` : `Draft ${id} marked published at ${data.url}.`);
      if (data.notified) {
        const n = data.notified;
        printInfo(`Told: ${[n.conversation_id && `conversation ${n.conversation_id}`, n.objective_id && `objective ${n.objective_id}`, n.inbox_item_id && `inbox ${n.inbox_item_id}`].filter(Boolean).join(', ') || 'inbox only'}.`);
      }
    });
}
