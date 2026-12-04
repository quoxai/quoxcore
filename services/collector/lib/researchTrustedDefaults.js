'use strict';

/**
 * researchTrustedDefaults.js (C3): the default curated trusted research list. Only hosts that do NOT serve
 * user-generated content are listed as whole domains. github.com serves user content, so it is path-scoped to the
 * reviewed global advisory database (/advisories/GHSA-<id>); a repo security advisory is NOT on the list, because
 * anyone can publish one on their own repo (it is readable only if its exact URL came back from a search).
 * Hosts with user-generated subdomains or paths (forums, wikis, mailing-list archives, package READMEs) are listed as
 * exact hosts and/or path-scoped, never as whole domains. DEFAULT_TRUSTED_SETTING is the same list in the RESEARCH_TRUSTED_DOMAINS setting syntax (registry default).
 */

const x = (domain, path) => ({ domain, exact: true, ...(path ? { paths: [path] } : {}) });
const DEFAULT_TRUSTED_ENTRIES = [
  { domain: 'nist.gov' },
  { domain: 'cisa.gov' },
  { domain: 'cve.org' },
  x('cve.mitre.org'),
  x('cveawg.mitre.org'), // CVE Services JSON API; read-only record data, no user-generated content
  x('www.kernel.org'), // kernel.org front site and releases only; no user content (lore.kernel.org mailing-list archive stays out)
  x('developers.cloudflare.com'), // Cloudflare product docs, maintainer-authored (community.cloudflare.com forum stays out)
  x('attack.mitre.org'),
  x('www.python.org'),
  x('docs.python.org'),
  x('peps.python.org'),
  x('go.dev'),
  x('tip.golang.org'), // Go project docs and release notes; no user-generated content (go.googlesource.com stays out)
  x('nginx.org', '/en/'),
  x('nginx.org', '/license'),
  x('www.postgresql.org', '/docs/'),
  x('www.postgresql.org', '/support/security/'),
  x('www.postgresql.org', '/about/news/'),
  { domain: 'openssl-library.org' },
  { domain: 'openssl.org' },
  { domain: 'openssh.com' },
  x('kubernetes.io'),
  { domain: 'msrc.microsoft.com' },
  x('www.rfc-editor.org'),
  x('datatracker.ietf.org', '/doc/'),
  { domain: 'security-tracker.debian.org' },
  { domain: 'ubuntu.com', paths: ['/security'] },
  { domain: 'github.com', paths: ['/advisories/ghsa-'] },
];

// Same list in the RESEARCH_TRUSTED_DOMAINS setting syntax: `=` prefix means exact host only; one path per token.
const DEFAULT_TRUSTED_SETTING = DEFAULT_TRUSTED_ENTRIES
  .map((e) => `${e.exact ? '=' : ''}${e.domain}${e.paths ? e.paths[0] : ''}`).join(',');

module.exports = { DEFAULT_TRUSTED_ENTRIES, DEFAULT_TRUSTED_SETTING };
