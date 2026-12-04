/**
 * 'blog.*' endpoints: BLOG-DRAFT. Blog drafts are NotesQ notes in the blog-drafts collection,
 * submitted and handed to the blog publisher through the collector
 * (services/collector/lib/blogDraftRoutes.js). Nothing here publishes.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const B = '/api/v1/blog/drafts';

export const blog = {
  'blog.drafts.submit': { method: 'POST', service: 'collector', path: () => B, tags: ['live-write'] },
  'blog.drafts.list': { method: 'GET', service: 'collector', path: () => B, tags: ['live-safe'] },
  'blog.drafts.get': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/${id}`, tags: ['live-safe'] },
  'blog.drafts.published': { method: 'POST', service: 'collector', path: ({ id }) => `${B}/${id}/published`, tags: ['live-write'] },
};
