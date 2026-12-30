/**
 * Marketplace catalog: curated Connectors with the URL, sign-in and scopes
 * filled in. Ships with each release, so self-hosted orgs get the same catalog.
 * Adding an entry still creates a draft that goes through review (ADR-0022).
 *
 * Every entry is a vendor-hosted remote MCP server, checked against the vendor's
 * docs on `verifiedAt`. Vendors move endpoints (Atlassian dropped /v1/sse, Asana
 * shut down V1), so re-check an entry before changing it.
 */

export const CATEGORIES = [
  'Productivity',
  'Engineering',
  'Data',
  'Project management',
  'Design',
  'Sales & CRM',
  'Support',
  'Finance',
  'Marketing & email',
  'Search & web',
] as const
export type Category = (typeof CATEGORIES)[number]

/**
 * How a member's AI tool signs in to the vendor:
 * - `dcr`: one-click: CheckRail identifies itself by its client ID metadata document (CIMD) where the vendor
 *   takes one, else registers a client on the fly (RFC 7591). Nothing to set up either way.
 * - `org_app`: the org creates an OAuth app at the vendor first (steps in the admin's sign-in setup).
 * - `headers`: an org-shared API key sent as a request header.
 * - `none`: a public server with no sign-in.
 *
 * ponytail: the value stays `dcr` for CIMD too; the admin sees one "registers itself" either way.
 * Servers that admit only allowlisted clients (Figma, ClickUp, Intercom) stay out until the vendor lists CheckRail.
 */
export type SignIn = 'dcr' | 'org_app' | 'headers' | 'none'

export interface CatalogConnector {
  /** Default connector id; also the tool-name prefix (`{slug}__{tool}`). */
  slug: string
  name: string
  publisher: string
  category: Category
  description: string
  url: string
  transport: 'http' | 'sse'
  signIn: SignIn
  /**
   * Space-separated OAuth scopes: what the server's 401 challenge or protected-resource
   * metadata advertises. The broker sends exactly these, and some providers (Slack,
   * Atlassian) refuse an authorize request without them. Empty asks for the provider default.
   */
  scopes: string
  status: 'ga' | 'preview'
  docsUrl: string
  /** When the URL and sign-in were last checked against the vendor docs (YYYY-MM-DD). */
  verifiedAt: string
  /** More categories it also shows under; `category` stays the primary one. */
  alsoIn?: Category[]
  /** The vendor's own domain, for its icon; defaults to the docs host (see siteOf). */
  site?: string
  /** A shared credential (`static_headers`): which form the credential step opens on, and its labels. */
  credential?: SharedCredential
  /**
   * Served by CheckRail's connector-host (ADR-0027): `url` is a path on it. The API lists the
   * entry only when CONNECTOR_HOST_URL is set, with the URL resolved against it.
   */
  hosted?: true
  /**
   * Listed so admins know it exists, but it can't be added yet; the text says why. ponytail: shown greyed
   * out rather than hidden. The upgrade path is broker support (CIMD, per-tenant URLs) or vendor allowlisting.
   */
  unavailable?: string
}

/** How a shared credential is entered: HTTP Basic, a Bearer token, or a named header. */
export type SharedCredential =
  | { scheme: 'basic'; labels: readonly [string, string] }
  | { scheme: 'bearer'; label: string }
  | { scheme: 'other'; header: string; label: string }

export const CONNECTORS: readonly CatalogConnector[] = [
  {
    slug: 'github', name: 'GitHub', publisher: 'GitHub', category: 'Engineering',
    description: 'Repos, issues, pull requests and Actions',
    url: 'https://api.githubcopilot.com/mcp/', transport: 'http', signIn: 'org_app', scopes: 'repo read:org', status: 'ga',
    docsUrl: 'https://github.com/github/github-mcp-server', verifiedAt: '2026-11-21', site: 'github.com',
  },
  {
    // offline_access is what gets a refresh token. Without tools=all, v2 hides most tools behind generic
    // dispatchers that tool policy can't see through.
    slug: 'atlassian', name: 'Atlassian', publisher: 'Atlassian', category: 'Project management',
    description: 'Jira and Confluence',
    url: 'https://mcp.atlassian.com/v2/mcp?tools=all', transport: 'http', signIn: 'org_app',
    scopes: 'offline_access read:me read:account read:jira:agent-interface write:jira:agent-interface search:jira:agent-interface read:confluence:agent-interface write:confluence:agent-interface search:confluence:agent-interface',
    status: 'ga', docsUrl: 'https://support.atlassian.com/atlassian-ai-gateway/docs/supported-tools/', verifiedAt: '2026-12-29', alsoIn: ['Engineering'],
  },
  {
    // Read-only; add chat:write, canvases:write etc. to let agents post.
    slug: 'slack', name: 'Slack', publisher: 'Slack', category: 'Productivity',
    description: 'Search channels, messages and files',
    url: 'https://mcp.slack.com/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'search:read.public search:read.private search:read.im search:read.mpim search:read.files search:read.users channels:history groups:history im:history mpim:history channels:read groups:read im:read mpim:read users:read users:read.email files:read canvases:read reactions:read',
    status: 'ga', docsUrl: 'https://docs.slack.dev/ai/mcp-server', verifiedAt: '2026-11-21', alsoIn: ['Support'], site: 'slack.com',
  },
  {
    slug: 'linear', name: 'Linear', publisher: 'Linear', category: 'Project management',
    description: 'Issues, projects and cycles',
    url: 'https://mcp.linear.app/mcp', transport: 'http', signIn: 'dcr', scopes: 'read write', status: 'ga',
    docsUrl: 'https://linear.app/docs/mcp', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    slug: 'notion', name: 'Notion', publisher: 'Notion', category: 'Productivity',
    description: 'Search and update pages and databases',
    url: 'https://mcp.notion.com/mcp', transport: 'http', signIn: 'dcr', scopes: 'default', status: 'ga',
    docsUrl: 'https://developers.notion.com/docs/mcp', verifiedAt: '2026-11-21', alsoIn: ['Project management'],
  },
  {
    // Advertises no required scope: empty asks for the provider default.
    slug: 'sentry', name: 'Sentry', publisher: 'Sentry', category: 'Engineering',
    description: 'Issues, releases and stack traces',
    url: 'https://mcp.sentry.dev/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/', verifiedAt: '2026-11-21',
  },
  {
    // V1 (/sse) shut down 5 Aug 2026. V2 has no dynamic registration: the org creates an MCP app in Asana.
    slug: 'asana', name: 'Asana', publisher: 'Asana', category: 'Project management',
    description: 'Tasks, projects and portfolios',
    url: 'https://mcp.asana.com/v2/mcp', transport: 'http', signIn: 'org_app', scopes: 'default', status: 'ga',
    docsUrl: 'https://developers.asana.com/docs/using-asanas-mcp-server', verifiedAt: '2026-11-21', alsoIn: ['Productivity'],
  },
  {
    // Append ?read_only=true to keep agents off writes.
    slug: 'supabase', name: 'Supabase', publisher: 'Supabase', category: 'Data',
    description: 'Databases, auth and storage',
    url: 'https://mcp.supabase.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://supabase.com/docs/guides/ai-tools/mcp', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    slug: 'neon', name: 'Neon', publisher: 'Neon', category: 'Data',
    description: 'Serverless Postgres projects, branches and queries',
    url: 'https://mcp.neon.tech/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://neon.com/docs/ai/neon-mcp-server', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    slug: 'prisma-postgres', name: 'Prisma Postgres', publisher: 'Prisma', category: 'Data',
    description: 'Prisma Postgres databases and migrations',
    url: 'https://mcp.prisma.io/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://www.prisma.io/docs/ai/tools/mcp-server', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    // EU projects are routed at sign-in.
    slug: 'posthog', name: 'PostHog', publisher: 'PostHog', category: 'Data',
    description: 'Product analytics, flags and experiments',
    url: 'https://mcp.posthog.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://posthog.com/docs/model-context-protocol', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    slug: 'airtable', name: 'Airtable', publisher: 'Airtable', category: 'Data',
    description: 'Bases, tables and records',
    url: 'https://mcp.airtable.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://airtable.com/developers/agents/mcp/getting-started', verifiedAt: '2026-11-21', alsoIn: ['Productivity'],
  },
  {
    // ?login switches the server from token auth to OAuth.
    slug: 'hugging-face', name: 'Hugging Face', publisher: 'Hugging Face', category: 'Data',
    description: 'Models, datasets and Spaces',
    url: 'https://huggingface.co/mcp?login', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://huggingface.co/docs/hub/hf-mcp-server', verifiedAt: '2026-11-21',
  },
  {
    slug: 'cloudflare', name: 'Cloudflare', publisher: 'Cloudflare', category: 'Engineering',
    description: 'The Cloudflare API: Workers, DNS, R2 and more',
    url: 'https://mcp.cloudflare.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/', verifiedAt: '2026-11-21',
  },
  {
    slug: 'cloudflare-docs', name: 'Cloudflare Docs', publisher: 'Cloudflare', category: 'Engineering',
    description: 'Search the Cloudflare developer docs',
    url: 'https://docs.mcp.cloudflare.com/mcp', transport: 'http', signIn: 'none', scopes: '', status: 'ga',
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/', verifiedAt: '2026-11-21', site: 'cloudflare.com',
  },
  {
    slug: 'netlify', name: 'Netlify', publisher: 'Netlify', category: 'Engineering',
    description: 'Sites, deploys and environment settings',
    url: 'https://netlify-mcp.netlify.app/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://docs.netlify.com/welcome/build-with-ai/netlify-mcp-server/', verifiedAt: '2026-11-21',
  },
  {
    slug: 'jam', name: 'Jam', publisher: 'Jam', category: 'Engineering',
    description: 'Bug reports with console, network and repro steps',
    url: 'https://mcp.jam.dev/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://jam.dev/docs/jam-mcp', verifiedAt: '2026-11-21',
  },
  {
    // Works without a key at lower rate limits.
    slug: 'context7', name: 'Context7', publisher: 'Upstash', category: 'Engineering',
    description: 'Current library docs and code examples',
    url: 'https://mcp.context7.com/mcp', transport: 'http', signIn: 'none', scopes: '', status: 'ga',
    docsUrl: 'https://context7.com/docs/resources/all-clients', verifiedAt: '2026-11-21',
  },
  {
    // An account admin may need to allow the MCP connector first.
    slug: 'monday', name: 'monday.com', publisher: 'monday.com', category: 'Project management',
    description: 'Boards, items and updates',
    url: 'https://mcp.monday.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://developer.monday.com/api-reference/docs/mondaycom-mcp', verifiedAt: '2026-11-21', alsoIn: ['Productivity'],
  },
  {
    // Enterprise plans: an admin enables MCP first.
    slug: 'miro', name: 'Miro', publisher: 'Miro', category: 'Design',
    description: 'Boards, diagrams and sticky notes',
    url: 'https://mcp.miro.com/', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://developers.miro.com/docs/miro-mcp', verifiedAt: '2026-11-21', alsoIn: ['Productivity'],
  },
  {
    slug: 'webflow', name: 'Webflow', publisher: 'Webflow', category: 'Design',
    description: 'Sites, CMS collections and pages',
    url: 'https://mcp.webflow.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://developers.webflow.com/mcp/reference/how-it-works', verifiedAt: '2026-11-21', alsoIn: ['Marketing & email'],
  },
  {
    slug: 'wix', name: 'Wix', publisher: 'Wix', category: 'Design',
    description: 'Sites, stores and bookings',
    url: 'https://mcp.wix.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://dev.wix.com/docs/api-reference/articles/wix-mcp/about-the-wix-mcp', verifiedAt: '2026-11-21', alsoIn: ['Marketing & email'],
  },
  {
    slug: 'dropbox', name: 'Dropbox', publisher: 'Dropbox', category: 'Productivity',
    description: 'Search and read files in Dropbox',
    url: 'https://mcp.dropbox.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://help.dropbox.com/integrations/connect-dropbox-mcp-server', verifiedAt: '2026-11-21',
  },
  {
    slug: 'granola', name: 'Granola', publisher: 'Granola', category: 'Productivity',
    description: 'Meeting notes and transcripts',
    url: 'https://mcp.granola.ai/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://docs.granola.ai/help-center/sharing/integrations/mcp', verifiedAt: '2026-11-21',
  },
  {
    slug: 'zapier', name: 'Zapier', publisher: 'Zapier', category: 'Productivity',
    description: 'Run actions across thousands of apps',
    url: 'https://mcp.zapier.com/api/v1/connect', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://docs.zapier.com/mcp/get-started/authentication', verifiedAt: '2026-11-21', alsoIn: ['Engineering'],
  },
  {
    slug: 'stripe', name: 'Stripe', publisher: 'Stripe', category: 'Finance',
    description: 'Customers, payments and subscriptions',
    url: 'https://mcp.stripe.com', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://docs.stripe.com/mcp', verifiedAt: '2026-11-21', alsoIn: ['Sales & CRM'],
  },
  {
    slug: 'square', name: 'Square', publisher: 'Square', category: 'Finance',
    description: 'Payments, orders and catalog',
    url: 'https://mcp.squareup.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://developer.squareup.com/docs/mcp', verifiedAt: '2026-11-21', site: 'squareup.com',
  },
  // From vendor docs, Nov 2026, not probed. Run "Test with your account" before enabling.
  {
    slug: 'resend', name: 'Resend', publisher: 'Resend', category: 'Marketing & email',
    description: 'Send email, manage domains and audiences',
    url: 'https://mcp.resend.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://resend.com', verifiedAt: '2026-11-21',
  },
  {
    // Owner, Admin and Manager roles only.
    slug: 'klaviyo', name: 'Klaviyo', publisher: 'Klaviyo', category: 'Marketing & email',
    description: 'Lists, campaigns and flows',
    url: 'https://mcp.klaviyo.com/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://www.klaviyo.com', verifiedAt: '2026-11-21',
  },
  {
    slug: 'brevo', name: 'Brevo', publisher: 'Brevo', category: 'Marketing & email',
    description: 'Contacts, campaigns and transactional email',
    url: 'https://mcp.brevo.com/v1/brevo/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://www.brevo.com', verifiedAt: '2026-11-21',
    credential: { scheme: 'bearer', label: 'MCP server API key' },
  },
  {
    slug: 'perplexity', name: 'Perplexity', publisher: 'Perplexity', category: 'Search & web',
    description: 'Web-grounded answers',
    url: 'https://api.perplexity.ai/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://www.perplexity.ai', verifiedAt: '2026-11-21', alsoIn: ['Productivity'],
    credential: { scheme: 'bearer', label: 'Perplexity API key' },
  },
  {
    slug: 'exa', name: 'Exa', publisher: 'Exa', category: 'Search & web',
    description: 'Web search and crawling',
    url: 'https://mcp.exa.ai/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://exa.ai', verifiedAt: '2026-11-21',
    credential: { scheme: 'other', header: 'x-api-key', label: 'Exa API key' },
  },
  {
    slug: 'tavily', name: 'Tavily', publisher: 'Tavily', category: 'Search & web',
    description: 'Search and extract web pages',
    url: 'https://mcp.tavily.com/mcp/', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://www.tavily.com', verifiedAt: '2026-11-21',
    credential: { scheme: 'bearer', label: 'Tavily API key' },
  },
  {
    slug: 'firecrawl', name: 'Firecrawl', publisher: 'Firecrawl', category: 'Search & web',
    description: 'Scrape, crawl and search the web',
    url: 'https://mcp.firecrawl.dev/v2/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://www.firecrawl.dev', verifiedAt: '2026-11-21',
    credential: { scheme: 'bearer', label: 'Firecrawl API key' },
  },
  {
    // Intercom's OAuth needs the callback allowlisted by Intercom support; an app access token works without.
    slug: 'intercom', name: 'Intercom', publisher: 'Intercom', category: 'Support',
    description: 'Conversations and contacts (US region)',
    url: 'https://mcp.intercom.com/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://developers.intercom.com/docs/guides/mcp', verifiedAt: '2026-11-21', alsoIn: ['Sales & CRM'],
    credential: { scheme: 'bearer', label: 'Access token' },
  },
  {
    slug: 'paddle', name: 'Paddle', publisher: 'Paddle', category: 'Finance',
    description: 'Products, prices and transactions',
    url: 'https://mcp.paddle.com/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://www.paddle.com', verifiedAt: '2026-11-21', alsoIn: ['Sales & CRM'],
    credential: { scheme: 'bearer', label: 'Live API key' },
  },
  // Hosted on connector-host (ADR-0027): vendors that ship stdio only.
  {
    // Read-only tools; the region is fixed per URL.
    slug: 'mailjet', name: 'Mailjet', publisher: 'Mailjet', category: 'Marketing & email',
    description: 'Contacts, campaigns and stats',
    url: '/mailjet/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'mailjet.com',
    credential: { scheme: 'basic', labels: ['API key', 'Secret key'] },
    hosted: true,
  },
  {
    slug: 'mailjet-eu', name: 'Mailjet (EU)', publisher: 'Mailjet', category: 'Marketing & email',
    description: 'EU-hosted Mailjet accounts',
    url: '/mailjet-eu/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'mailjet.com',
    credential: { scheme: 'basic', labels: ['API key', 'Secret key'] },
    hosted: true,
  },
  {
    // Keeps its own defaults: read-only, no user PII, no sends.
    slug: 'iterable', name: 'Iterable', publisher: 'Iterable', category: 'Marketing & email',
    description: 'Campaigns, lists and templates (read-only)',
    url: '/iterable/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'iterable.com',
    credential: { scheme: 'bearer', label: 'Server-side API key' },
    hosted: true,
  },
  {
    slug: 'iterable-eu', name: 'Iterable (EU)', publisher: 'Iterable', category: 'Marketing & email',
    description: 'EU data center projects',
    url: '/iterable-eu/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'iterable.com',
    credential: { scheme: 'bearer', label: 'Server-side API key' },
    hosted: true,
  },
  {
    // Mailgun and Postmark include send tools: the Lock it down step should deny them unless wanted.
    slug: 'mailgun', name: 'Mailgun', publisher: 'Mailgun', category: 'Marketing & email',
    description: 'Domains, stats and sending',
    url: '/mailgun/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'mailgun.com',
    credential: { scheme: 'bearer', label: 'Mailgun API key' },
    hosted: true,
  },
  {
    slug: 'mailgun-eu', name: 'Mailgun (EU)', publisher: 'Mailgun', category: 'Marketing & email',
    description: 'EU-region Mailgun accounts',
    url: '/mailgun-eu/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'mailgun.com',
    credential: { scheme: 'bearer', label: 'Mailgun API key' },
    hosted: true,
  },
  {
    slug: 'brave-search', name: 'Brave Search', publisher: 'Brave', category: 'Search & web',
    description: 'Web, news and image search (read-only)',
    url: '/brave-search/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'brave.com',
    credential: { scheme: 'bearer', label: 'Brave Search API key' },
    hosted: true,
  },
  {
    // Optional extra headers: X-Postmark-Default-Sender, X-Postmark-Message-Stream.
    slug: 'postmark', name: 'Postmark', publisher: 'Postmark', category: 'Marketing & email',
    description: 'Send email, templates and bounces',
    url: '/postmark/mcp', transport: 'http', signIn: 'headers', scopes: '', status: 'ga',
    docsUrl: 'https://github.com/CheckRail-AI/checkrail/blob/main/docs/adr/0027-hosted-connectors.md', verifiedAt: '2026-11-21', site: 'postmarkapp.com',
    credential: { scheme: 'bearer', label: 'Server Token' },
    hosted: true,
  },
  // The org creates an OAuth app at the vendor; the steps are in the admin's sign-in setup.
  // Google Workspace: scopes are the ones Google documents per server. /mcp/v1self is Google's endpoint for
  // hosts without MCP form elicitation: it leaves out the tools that always ask the user first (send email, share
  // a file, delete an event). The gateway calls /mcp/v1 instead for AI apps that can show Google's approval
  // prompt (apps/gateway/src/upstream/approvals.ts), so scopes cover the full tool list.
  {
    // gmail.modify is for labels, trash and spam. create_filter also needs gmail.settings.basic, left out on purpose.
    slug: 'gmail', name: 'Gmail', publisher: 'Google', category: 'Productivity',
    description: 'Search, read, label, draft and send email',
    url: 'https://gmailmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server', verifiedAt: '2026-12-29', alsoIn: ['Sales & CRM'], site: 'mail.google.com',
  },
  {
    slug: 'google-calendar', name: 'Google Calendar', publisher: 'Google', category: 'Productivity',
    description: 'Find free time and manage events',
    url: 'https://calendarmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.freebusy https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.events', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server', verifiedAt: '2026-12-29', alsoIn: ['Sales & CRM'], site: 'calendar.google.com',
  },
  {
    slug: 'google-drive', name: 'Google Drive', publisher: 'Google', category: 'Productivity',
    description: 'Search, read and create files',
    url: 'https://drivemcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/drive/api/guides/configure-mcp-server', verifiedAt: '2026-12-29', site: 'drive.google.com',
  },
  {
    slug: 'google-sheets', name: 'Google Sheets', publisher: 'Google', category: 'Productivity',
    description: 'Read and edit spreadsheets',
    url: 'https://sheetsmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/spreadsheets.readonly https://www.googleapis.com/auth/spreadsheets', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', alsoIn: ['Data'], site: 'sheets.google.com',
  },
  {
    slug: 'google-docs', name: 'Google Docs', publisher: 'Google', category: 'Productivity',
    description: 'Read and edit documents',
    url: 'https://docsmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/documents.readonly https://www.googleapis.com/auth/documents', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', site: 'docs.google.com',
  },
  {
    slug: 'google-slides', name: 'Google Slides', publisher: 'Google', category: 'Productivity',
    description: 'Read and edit presentations',
    url: 'https://slidesmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/presentations.readonly https://www.googleapis.com/auth/presentations', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', site: 'slides.google.com',
  },
  {
    slug: 'google-chat', name: 'Google Chat', publisher: 'Google', category: 'Productivity',
    description: 'Search, read and send messages',
    url: 'https://chatmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/chat.spaces.readonly https://www.googleapis.com/auth/chat.memberships.readonly https://www.googleapis.com/auth/chat.messages.readonly https://www.googleapis.com/auth/chat.messages.create https://www.googleapis.com/auth/chat.users.readstate https://www.googleapis.com/auth/chat.users.spacesettings https://www.googleapis.com/auth/chat.memberships https://www.googleapis.com/auth/chat.messages.reactions.create https://www.googleapis.com/auth/chat.spaces.create', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', site: 'chat.google.com',
  },
  {
    slug: 'google-tasks', name: 'Google Tasks', publisher: 'Google', category: 'Productivity',
    description: 'Task lists and to-dos',
    url: 'https://tasksmcp.googleapis.com/mcp/v1self', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/tasks.readonly https://www.googleapis.com/auth/tasks', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', alsoIn: ['Project management'], site: 'tasks.google.com',
  },
  {
    // The People API server never asks for approval, so it has no /mcp/v1self.
    slug: 'google-contacts', name: 'Google Contacts', publisher: 'Google', category: 'Productivity',
    description: 'Look up contacts and people in your directory',
    url: 'https://people.googleapis.com/mcp/v1', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/directory.readonly https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/contacts.readonly', status: 'ga',
    docsUrl: 'https://developers.google.com/workspace/guides/configure-mcp-servers', verifiedAt: '2026-12-29', alsoIn: ['Sales & CRM'], site: 'contacts.google.com',
  },
  {
    // HubSpot sets scopes from the server\'s tools at install time, so none are requested.
    slug: 'hubspot', name: 'HubSpot', publisher: 'HubSpot', category: 'Sales & CRM',
    description: 'Contacts, companies, deals and tickets',
    url: 'https://mcp.hubspot.com', transport: 'http', signIn: 'org_app',
    scopes: '', status: 'ga',
    docsUrl: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server', verifiedAt: '2026-11-22', alsoIn: ['Marketing & email'],
  },
  {
    // docgen.readwrite (Box Doc Gen) needs Enterprise Advanced; add it by hand if you have it.
    slug: 'box', name: 'Box', publisher: 'Box', category: 'Productivity',
    description: 'Search files and ask Box AI about them',
    url: 'https://mcp.box.com', transport: 'http', signIn: 'org_app',
    scopes: 'root_readwrite ai.readwrite', status: 'ga',
    docsUrl: 'https://developer.box.com/guides/box-mcp/remote/', verifiedAt: '2026-11-22',
  },
  {
    // sobject-all is full CRUD; sobject-reads is read-only. Sandbox orgs use /mcp/v1/sandbox/{server}.
    slug: 'salesforce', name: 'Salesforce', publisher: 'Salesforce', category: 'Sales & CRM',
    description: 'Query, create and update records',
    url: 'https://api.salesforce.com/platform/mcp/v1/platform/sobject-all', transport: 'http', signIn: 'org_app',
    scopes: 'mcp_api refresh_token', status: 'ga',
    docsUrl: 'https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/create-external-client-app.html', verifiedAt: '2026-11-22', alsoIn: ['Support'],
  },
  {
    // Scopes from the 401 challenge and protected-resource metadata; app.attio.com advertises a registration_endpoint.
    slug: 'attio', name: 'Attio', publisher: 'Attio', category: 'Sales & CRM',
    description: 'Records, lists, notes and tasks',
    url: 'https://mcp.attio.com/mcp', transport: 'http', signIn: 'dcr', scopes: 'openid offline_access mcp', status: 'ga',
    docsUrl: 'https://docs.attio.com/mcp/overview', verifiedAt: '2026-12-07',
  },
  {
    // URL from a working org connector; one-click sign-in confirmed there (the vendor docs weren't reachable when added).
    slug: 'hunter', name: 'Hunter', publisher: 'Hunter', category: 'Sales & CRM',
    description: 'Find and verify email addresses, run outreach sequences',
    url: 'https://mcp.hunter.io/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'ga',
    docsUrl: 'https://hunter.io', verifiedAt: '2026-11-22', alsoIn: ['Marketing & email'],
  },
  {
    // URL from the official MCP Registry (com.everyapp/openseo) and a working org connector, which signs in one-click.
    slug: 'openseo', name: 'OpenSEO', publisher: 'OpenSEO', category: 'Marketing & email',
    description: 'Keyword research, site audits and rank tracking',
    url: 'https://app.openseo.so/mcp', transport: 'http', signIn: 'dcr', scopes: '', status: 'preview',
    docsUrl: 'https://openseo.so', verifiedAt: '2026-11-22', alsoIn: ['Search & web'],
  },
  {
    // Scopes are set per tool on the Zoom app, so none are requested here.
    slug: 'zoom', name: 'Zoom', publisher: 'Zoom', category: 'Productivity',
    description: 'Meetings, recordings and Zoom Docs',
    url: 'https://mcp.zoom.us/mcp/zoom/streamable', transport: 'http', signIn: 'org_app',
    scopes: '', status: 'ga',
    docsUrl: 'https://developers.zoom.us/docs/mcp/', verifiedAt: '2026-11-22', alsoIn: ['Sales & CRM'],
  },
  {
    // Work IQ MCP: one URL for every tenant, Entra sign-in (no DCR). Scope from its protected-resource
    // metadata (fdcc1f02-… is the Work IQ app); offline_access gets a refresh token. Replaces the
    // per-tenant agent365.svc.cloud.microsoft servers, which Microsoft keeps for backward compatibility only.
    slug: 'microsoft-365', name: 'Microsoft 365', publisher: 'Microsoft', category: 'Productivity',
    description: 'Outlook mail, calendar, Teams, SharePoint and OneDrive',
    url: 'https://workiq.svc.cloud.microsoft/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'fdcc1f02-fc51-4226-8753-f668596af7f7/WorkIQAgent.Ask offline_access', status: 'preview',
    docsUrl: 'https://learn.microsoft.com/microsoft-365/copilot/extensibility/work-iq/mcp/overview', verifiedAt: '2026-11-30', site: 'microsoft365.com',
  },
  {
    slug: 'vercel', name: 'Vercel', publisher: 'Vercel', category: 'Engineering',
    description: 'Projects, deployments and logs',
    url: 'https://mcp.vercel.com', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'ga',
    docsUrl: 'https://vercel.com/docs/agent-resources/vercel-mcp', verifiedAt: '2026-12-10',
  },
  {
    slug: 'canva', name: 'Canva', publisher: 'Canva', category: 'Design',
    description: 'Search and create designs',
    url: 'https://mcp.canva.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'ga',
    docsUrl: 'https://www.canva.dev/docs/mcp/', verifiedAt: '2026-12-10', alsoIn: ['Marketing & email'], site: 'canva.com',
  },
  {
    // CIMD only (no registration_endpoint). Scopes are its protected-resource scopes_supported; members narrow them on ElevenLabs' consent screen.
    slug: 'elevenlabs', name: 'ElevenLabs', publisher: 'ElevenLabs', category: 'Design',
    description: 'Speech, voices, music, sound effects and voice agents',
    url: 'https://api.elevenlabs.io/v1/mcp', transport: 'http', signIn: 'dcr',
    scopes:
      'convai_read convai_write text_to_speech speech_history_read flows image_video_generation voice_generation ads_read ads_write user_read pronunciation_dictionaries_read pronunciation_dictionaries_write webhooks_write',
    status: 'preview',
    docsUrl: 'https://elevenlabs.io/mcp', verifiedAt: '2026-12-10', alsoIn: ['Marketing & email'],
  },
  {
    // GitLab.com only: self-managed GitLab serves the same path on its own host. Registration is limited to 10 an hour per IP.
    slug: 'gitlab', name: 'GitLab', publisher: 'GitLab', category: 'Engineering',
    description: 'Projects, issues, merge requests and pipelines',
    url: 'https://gitlab.com/api/v4/mcp', transport: 'http', signIn: 'dcr',
    scopes: 'mcp', status: 'preview',
    docsUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/', verifiedAt: '2026-12-29', alsoIn: ['Project management'],
  },
  {
    // One host per Datadog site; US3, US5, AP1, AP2 and UK1 follow the same pattern. The org's Datadog admin allowlists the callback URL first.
    slug: 'datadog', name: 'Datadog', publisher: 'Datadog', category: 'Engineering',
    description: 'Logs, metrics, traces, monitors and incidents (US1)',
    url: 'https://mcp.datadoghq.com/v1/mcp', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'preview',
    docsUrl: 'https://docs.datadoghq.com/mcp_server/setup/', verifiedAt: '2026-12-29',
  },
  {
    slug: 'datadog-eu', name: 'Datadog (EU)', publisher: 'Datadog', category: 'Engineering',
    description: 'Logs, metrics, traces, monitors and incidents (EU1)',
    url: 'https://mcp.datadoghq.eu/v1/mcp', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'preview',
    docsUrl: 'https://docs.datadoghq.com/mcp_server/setup/', verifiedAt: '2026-12-29',
  },
  {
    // Scope from its protected-resource metadata. Members also need the project's MCP Tool User, BigQuery Job User and Data Viewer roles.
    slug: 'bigquery', name: 'BigQuery', publisher: 'Google', category: 'Data',
    description: 'Explore datasets and run SQL queries',
    url: 'https://bigquery.googleapis.com/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'https://www.googleapis.com/auth/bigquery', status: 'preview',
    docsUrl: 'https://docs.cloud.google.com/bigquery/docs/use-bigquery-mcp', verifiedAt: '2026-12-29',
  },
  {
    // US, EU and India projects have separate hosts. An org admin may need to turn MCP on first.
    slug: 'mixpanel', name: 'Mixpanel', publisher: 'Mixpanel', category: 'Data',
    description: 'Product analytics, funnels and retention',
    url: 'https://mcp.mixpanel.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: 'projects analysis events insights segmentation retention data:read funnels flows data_definitions agent_flows alerts annotations bookmarks business_context cohorts context custom_alerts custom_events custom_properties dashboard_reports experiments feature_flags metrics user_details', status: 'preview',
    docsUrl: 'https://docs.mixpanel.com/docs/mcp', verifiedAt: '2026-12-29', alsoIn: ['Marketing & email'],
  },
  {
    slug: 'mixpanel-eu', name: 'Mixpanel (EU)', publisher: 'Mixpanel', category: 'Data',
    description: 'Product analytics for projects stored in the EU',
    url: 'https://mcp-eu.mixpanel.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: 'projects analysis events insights segmentation retention data:read funnels flows data_definitions agent_flows alerts annotations bookmarks business_context cohorts context custom_alerts custom_events custom_properties dashboard_reports experiments feature_flags metrics user_details', status: 'preview',
    docsUrl: 'https://docs.mixpanel.com/docs/mcp', verifiedAt: '2026-12-29', alsoIn: ['Marketing & email'],
  },
  {
    slug: 'mixpanel-in', name: 'Mixpanel (India)', publisher: 'Mixpanel', category: 'Data',
    description: 'Product analytics for projects stored in India',
    url: 'https://mcp-in.mixpanel.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: 'projects analysis events insights segmentation retention data:read funnels flows data_definitions agent_flows alerts annotations bookmarks business_context cohorts context custom_alerts custom_events custom_properties dashboard_reports experiments feature_flags metrics user_details', status: 'preview',
    docsUrl: 'https://docs.mixpanel.com/docs/mcp', verifiedAt: '2026-12-29', alsoIn: ['Marketing & email'],
  },
  {
    // No DCR. `write` is Classic User OAuth's read and write scope; use `read` to keep Agent Clients off writes.
    slug: 'pagerduty', name: 'PagerDuty', publisher: 'PagerDuty', category: 'Engineering',
    description: 'Incidents, on-call schedules and services',
    url: 'https://mcp.pagerduty.com/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'write', status: 'preview',
    docsUrl: 'https://docs.pagerduty.com/ai-automation/advance/pagerduty-mcp-server', verifiedAt: '2026-12-29', alsoIn: ['Support'],
  },
  {
    slug: 'pagerduty-eu', name: 'PagerDuty (EU)', publisher: 'PagerDuty', category: 'Engineering',
    description: 'Incidents, on-call schedules and services (EU)',
    url: 'https://mcp.eu.pagerduty.com/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'write', status: 'preview',
    docsUrl: 'https://docs.pagerduty.com/ai-automation/advance/pagerduty-mcp-server', verifiedAt: '2026-12-29', alsoIn: ['Support'],
  },
  {
    // Read-only; drop `.read` from the invoices, payments, banktransactions, manualjournals and contacts scopes to let Agent Clients write.
    // A PKCE app: a client ID and no secret.
    slug: 'xero', name: 'Xero', publisher: 'Xero', category: 'Finance',
    description: 'Invoices, contacts, bank transactions and reports',
    url: 'https://api.xero.com/mcp/v1', transport: 'http', signIn: 'org_app',
    scopes: 'offline_access accounting.invoices.read accounting.payments.read accounting.banktransactions.read accounting.manualjournals.read accounting.contacts.read accounting.settings.read accounting.reports.aged.read accounting.reports.balancesheet.read accounting.reports.profitandloss.read accounting.reports.trialbalance.read', status: 'preview',
    docsUrl: 'https://developer.xero.com/documentation/guides/remote-mcp/overview/', verifiedAt: '2026-12-29',
  },
  {
    slug: 'calendly', name: 'Calendly', publisher: 'Calendly', category: 'Productivity',
    description: 'Event types, availability and bookings',
    url: 'https://mcp.calendly.com', transport: 'http', signIn: 'dcr',
    scopes: 'mcp:scheduling:read mcp:scheduling:write', status: 'preview',
    docsUrl: 'https://developer.calendly.com/calendly-mcp-server', verifiedAt: '2026-12-29', alsoIn: ['Sales & CRM'],
  },
  {
    // No DCR. What members can do comes from the permissions set on the org's Front app.
    slug: 'front', name: 'Front', publisher: 'Front', category: 'Support',
    description: 'Shared inboxes, conversations and drafts',
    url: 'https://mcp.frontapp.com/mcp', transport: 'http', signIn: 'org_app',
    scopes: 'feature:mcp', status: 'preview',
    docsUrl: 'https://dev.frontapp.com/docs/mcp-server', verifiedAt: '2026-12-29',
  },
  {
    // Empty grants the scopes set on the org's Gong integration. Members need a paid Gong seat; queries use Gong credits.
    slug: 'gong', name: 'Gong', publisher: 'Gong', category: 'Sales & CRM',
    description: 'Calls, accounts and deal insights',
    url: 'https://mcp.gong.io/mcp', transport: 'http', signIn: 'org_app',
    scopes: '', status: 'preview',
    docsUrl: 'https://help.gong.io/docs/create-an-integration-to-connect-to-the-mcp-server', verifiedAt: '2026-12-29',
  },
  {
    // Cloud stacks only. Each member who connects counts as a Grafana Assistant active user.
    slug: 'grafana-cloud', name: 'Grafana Cloud', publisher: 'Grafana Labs', category: 'Engineering',
    description: 'Dashboards, metrics, logs and alerts',
    url: 'https://mcp.grafana.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: 'grafana:read grafana:query grafana:write', status: 'preview',
    docsUrl: 'https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/', verifiedAt: '2026-12-29', alsoIn: ['Data'],
  },
  // Known but not addable yet; shown greyed out with the reason.
  {
    slug: 'figma', name: 'Figma', publisher: 'Figma', category: 'Design',
    description: 'Design context for code and diagrams',
    url: 'https://mcp.figma.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'preview',
    docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation', verifiedAt: '2026-11-22', alsoIn: ['Engineering'],
    unavailable: 'Figma only accepts clients in its MCP catalog',
  },
  {
    slug: 'clickup', name: 'ClickUp', publisher: 'ClickUp', category: 'Project management',
    description: 'Tasks, docs and goals',
    url: 'https://mcp.clickup.com/mcp', transport: 'http', signIn: 'dcr',
    scopes: '', status: 'ga',
    docsUrl: 'https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server', verifiedAt: '2026-11-22', alsoIn: ['Productivity'],
    unavailable: 'ClickUp only accepts clients it has reviewed',
  },
]

/**
 * Where a catalog skill comes from. Third-party skills are fetched at install time
 * from a pinned commit and never vendored here; CheckRail's own live in
 * `apps/api/skill-packs/` and ship in the image.
 */
export type SkillSource =
  | { kind: 'git'; repoUrl: string; ref: string; skill: string }
  | { kind: 'first_party'; path: string }

export interface CatalogSkill {
  /** SkillPack slug: the skill's frontmatter `name`, which ADR-0016 resolves dependencies by. */
  slug: string
  publisher: string
  category: Category
  description: string
  source: SkillSource
  /** SPDX id from the skill's or repository's license file. */
  license: string
  /** Catalog connectors the skill calls; empty when it needs none. */
  uses: string[]
  /** The publisher's domain, for its icon. */
  site?: string
}

const ANTHROPIC = { repoUrl: 'https://github.com/anthropics/skills', ref: 'e4bb5d960d87126ff3b3a8af1a104b7db67560ba' }
const anthropic = (skill: string, category: Category, description: string): CatalogSkill => ({
  slug: skill, publisher: 'Anthropic', category, description, license: 'Apache-2.0', uses: [], site: 'anthropic.com',
  source: { kind: 'git', ...ANTHROPIC, skill },
})
const firstParty = (slug: string, category: Category, description: string, uses: string[]): CatalogSkill => ({
  slug, publisher: 'CheckRail', category, description, license: 'AGPL-3.0-only', uses,
  source: { kind: 'first_party', path: `apps/api/skill-packs/${slug}` },
})

export const SKILLS: readonly CatalogSkill[] = [
  firstParty('pr-review', 'Engineering', 'Review a pull request against the issue and team rules', ['github']),
  firstParty('incident-triage', 'Engineering', 'Group Sentry errors and draft Linear tickets', ['sentry', 'linear']),
  firstParty('weekly-status', 'Project management', 'Write the weekly update from Linear and Slack', ['linear', 'slack']),
  anthropic('docx', 'Productivity', 'Create and edit Word documents'),
  anthropic('xlsx', 'Productivity', 'Build and analyse spreadsheets'),
  anthropic('pptx', 'Productivity', 'Create and edit slide decks'),
  anthropic('pdf', 'Productivity', 'Read, fill, merge and split PDFs'),
  anthropic('internal-comms', 'Productivity', 'Write status reports, newsletters and FAQs'),
  anthropic('mcp-builder', 'Engineering', 'Build a new MCP server'),
  anthropic('webapp-testing', 'Engineering', 'Test a local web app with Playwright'),
  anthropic('skill-creator', 'Engineering', 'Write and evaluate new skills'),
  anthropic('frontend-design', 'Design', 'Build distinctive, production-grade UI'),
  {
    slug: 'find-bugs', publisher: 'Sentry', category: 'Engineering', description: 'Find bugs and security issues in branch changes',
    license: 'Apache-2.0', uses: [], site: 'sentry.io',
    source: { kind: 'git', repoUrl: 'https://github.com/getsentry/skills', ref: 'a582c51ee29d0f35e6ac321340796f77d43da733', skill: 'find-bugs' },
  },
  {
    slug: 'gha-security-review', publisher: 'Sentry', category: 'Engineering', description: 'Audit GitHub Actions workflows for exploits',
    license: 'Apache-2.0', uses: [], site: 'sentry.io',
    source: { kind: 'git', repoUrl: 'https://github.com/getsentry/skills', ref: 'a582c51ee29d0f35e6ac321340796f77d43da733', skill: 'gha-security-review' },
  },
  {
    slug: 'vercel-react-best-practices', publisher: 'Vercel', category: 'Engineering', description: 'React and Next.js performance guidelines',
    license: 'MIT', uses: [], site: 'vercel.com',
    source: { kind: 'git', repoUrl: 'https://github.com/vercel-labs/agent-skills', ref: '5a37a6329fbad3666c3207392a6a7c0110e92efb', skill: 'react-best-practices' },
  },
  {
    slug: 'supabase-postgres-best-practices', publisher: 'Supabase', category: 'Data', description: 'Postgres schema, query and RLS best practices',
    license: 'MIT', uses: [], site: 'supabase.com',
    source: { kind: 'git', repoUrl: 'https://github.com/supabase/agent-skills', ref: 'c9be0e931b7930f7d02126d04774d904c381e7d7', skill: 'supabase-postgres-best-practices' },
  },
  {
    slug: 'wrangler', publisher: 'Cloudflare', category: 'Engineering', description: 'Develop, preview and deploy with Wrangler',
    license: 'Apache-2.0', uses: [], site: 'cloudflare.com',
    source: { kind: 'git', repoUrl: 'https://github.com/cloudflare/skills', ref: '5108325ecceabc899c761e07aa617b09c02445ee', skill: 'wrangler' },
  },
]

/** The catalog entry a connector URL came from, for the review's `curated` finding. */
export function curatedConnector(url: string, connectorHostUrl?: string): CatalogConnector | undefined {
  // A hosted entry counts only on this deployment's connector-host, never on a lookalike path elsewhere.
  return CONNECTORS.find((c) => !c.unavailable && (c.hosted ? Boolean(connectorHostUrl) && url === `${connectorHostUrl}${c.url}` : c.url === url))
}

/**
 * The catalog skill a SkillPack version was imported from: the same repository,
 * commit and folder, or CheckRail's own folder. A different commit is not curated.
 */
export function curatedSkill(source: string, sourceRef: unknown): CatalogSkill | undefined {
  const ref = (sourceRef ?? {}) as { gitUrl?: string; sha?: string; skill?: string; path?: string }
  return SKILLS.find((s) =>
    s.source.kind === 'git'
      ? source === 'git' && ref.gitUrl === s.source.repoUrl && ref.sha === s.source.ref && ref.skill === s.source.skill
      : source === 'first_party' && ref.path === s.source.path,
  )
}

/**
 * Whether a version came from this catalog skill: the same repository and folder at any commit,
 * or CheckRail's own folder. Looser than curatedSkill, so a pack imported before the pin moved
 * still counts as the Marketplace's.
 */
export function importedFrom(skill: CatalogSkill, source: string, sourceRef: unknown): boolean {
  const ref = (sourceRef ?? {}) as { gitUrl?: string; skill?: string; path?: string }
  return skill.source.kind === 'git'
    ? source === 'git' && ref.gitUrl === skill.source.repoUrl && ref.skill === skill.source.skill
    : source === 'first_party' && ref.path === skill.source.path
}

/** `{ curated }` for a risk-report input when the connector URL is a catalog entry, else `{}`. */
export function curatedPin(url: string, connectorHostUrl?: string): { curated?: { publisher: string; pin: string } } {
  const c = curatedConnector(url, connectorHostUrl)
  return c ? { curated: { publisher: c.publisher, pin: `${c.name} · ${url}` } } : {}
}

/** `{ curated }` for a risk-report input when the version matches a catalog skill pin, else `{}`. */
export function curatedSkillPin(source: string, sourceRef: unknown): { curated?: { publisher: string; pin: string } } {
  const s = curatedSkill(source, sourceRef)
  if (!s) return {}
  const pin = s.source.kind === 'git' ? `${s.source.repoUrl}@${s.source.ref.slice(0, 12)} · ${s.source.skill}` : s.source.path
  return { curated: { publisher: s.publisher, pin } }
}

/**
 * The domain a catalog entry's icon is fetched from: its `site`, else the docs host
 * without its first label when that leaves a registrable domain (docs.sentry.io → sentry.io).
 * ponytail: the label trim is naive, fine for this static list; a multi-part TLD (co.uk) would need a public-suffix list.
 */
export function siteOf(entry: { site?: string; docsUrl?: string }): string | null {
  if (entry.site) return entry.site
  if (!entry.docsUrl) return null
  const host = new URL(entry.docsUrl).hostname
  const labels = host.split('.')
  return labels.length > 2 ? labels.slice(1).join('.') : host
}

/** Icon domains for AI tools (apps/admin connectors/vendor-logo.tsx AI_TOOL_ICONS); keep the two in step. */
export const AI_TOOL_SITES = [
  'claude.ai',
  'chatgpt.com',
  'openai.com',
  'cursor.com',
  'gemini.google.com',
  'copilot.microsoft.com',
  'github.com',
  'code.visualstudio.com',
  'antigravity.google',
  'opencode.ai',
  'google.com',
  'modelcontextprotocol.io',
] as const

/** Where the admin loads a site's icon from (routes/marketplace.ts). */
export const iconPath = (site: string) => `/v1/public/marketplace-icons/${site}`

const hostOf = (url: string | null | undefined) => {
  try {
    return url ? new URL(url).hostname : null
  } catch {
    return null
  }
}

/**
 * An org connector's icon: the Marketplace entry at the same URL (a hosted one only on this
 * deployment's connector-host) or host, else the one with the same slug. Null for
 * the org's own servers, which keep the monogram: their hosts are never fetched.
 */
export function connectorIcon(c: { slug: string; url?: string | null }, connectorHostUrl?: string): string | null {
  const host = hostOf(c.url)
  const entry =
    (c.url && curatedConnector(c.url, connectorHostUrl)) ||
    (host && CONNECTORS.find((e) => !e.hosted && hostOf(e.url) === host)) ||
    CONNECTORS.find((e) => e.slug === c.slug)
  const site = entry ? siteOf(entry) : null
  return site ? iconPath(site) : null
}

/** Every domain the icon route may fetch: only catalog sites, so it can't be pointed anywhere else. */
export const ICON_SITES: ReadonlySet<string> = new Set([
  ...[...CONNECTORS, ...SKILLS].map((e) => siteOf(e)).filter((d): d is string => Boolean(d)),
  ...AI_TOOL_SITES,
])
