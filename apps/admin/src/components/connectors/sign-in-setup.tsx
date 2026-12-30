'use client'

import { useEffect, useRef, useState } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import type { SharedCredential } from './types'
import { ShieldAlert } from 'lucide-react'

export interface ServerRow {
  serverId: string
  displayName: string
  url: string
  authType?: 'oauth' | 'client_credentials'
  scopes: string[]
  app: {
    clientId: string
    secretConfigured: boolean
    source: 'admin' | 'dcr' | 'cimd'
    issuer: string
    authorizationEndpoint: string
    tokenEndpoint: string
    revocationEndpoint: string | null
  } | null
}

export interface AccountRow {
  id: string
  serverId: string
  memberEmail: string | null
  memberName: string | null
  grantedScopes: string | null
  expiresAt: string | null
  refreshable: boolean
  lastUsedAt: string | null
  linkedAt: string
}

export interface Overview {
  enabled: boolean
  callbackUrl: string
  servers: ServerRow[]
  linkedAccounts: AccountRow[]
}

/** One setup step; `copy` is a value the admin pastes at the provider. */
type Step = { text: string; copy?: string }
type SetupContext = { callbackUrl: string; scopes: string[] }
/** A lock-down item. `title` is what gets stored when an admin ticks it (max 200 chars): keep it stable, reword `how` freely. */
export type LockItem = { title: string; how: string; where?: string[] }

/**
 * Per provider, checked against vendor docs Oct 2026: whether CheckRail can register itself (RFC 7591),
 * the click-by-click app setup when it cannot, anything left to do at the provider after registering,
 * and the provider-side lock-in that leaves this app the only way in.
 */
const PROVIDERS: {
  match: RegExp
  name: string
  selfRegister: boolean
  connect?: (c: SetupContext) => Step[]
  afterRegister?: (c: SetupContext) => Step[]
  lockDown: LockItem[]
}[] = [
  {
    match: /github/i,
    name: 'GitHub',
    selfRegister: false,
    connect: ({ callbackUrl, scopes }) => [
      { text: 'In GitHub, open your organization › Settings › Developer settings › OAuth Apps › New Org OAuth App.' },
      { text: 'Name it “CheckRail”, set Homepage URL to your company’s website, and paste this as the Authorization callback URL:', copy: callbackUrl },
      { text: 'Click Register application, then Generate a new client secret.' },
      { text: 'Copy the Client ID and the new secret into the fields below, and click Save OAuth app.' },
      ...(scopes.length ? [{ text: `Nothing to set for scopes in GitHub: CheckRail asks for ${scopes.join(', ')} when each member signs in.` }] : []),
    ],
    lockDown: [
      {
        title: 'OAuth app access restricted to apps you approve',
        how: 'Organization › Settings › Third-party Access › OAuth app policy: keep access restrictions on. Apps your organization owns, like this one, are allowed; leave every other app unapproved.',
      },
      {
        title: 'Members can’t request other apps',
        how: 'Turn off OAuth app access requests, and restrict GitHub App installation to organization owners.',
      },
      {
        title: 'Personal access tokens need approval',
        how: 'Organization › Settings › Personal access tokens › Settings: require approval for fine-grained tokens, and restrict classic tokens. Tokens bypass OAuth app restrictions.',
      },
    ],
  },
  {
    match: /atlassian/i,
    name: 'Atlassian',
    selfRegister: true,
    afterRegister: ({ callbackUrl }) => [
      { text: 'In Atlassian Administration (admin.atlassian.com), open Connectors › Atlassian MCP server › Add domain, and paste this exactly, with the /** at the end. Sign-in fails until it is there:', copy: `${new URL(callbackUrl).origin}/**` },
    ],
    lockDown: [
      {
        title: 'Only the domains you add can sign in',
        how: 'admin.atlassian.com › Connectors › Atlassian MCP server: deselect Allow Atlassian supported domains.',
      },
      {
        title: 'API-token sign-in turned off',
        how: 'Same page › Authentication: turn API token off. API tokens skip the domain allowlist.',
      },
      {
        title: 'Gateway IPs on your IP allowlist (optional)',
        how: 'admin.atlassian.com › Security › IP allowlists: add the CheckRail gateway’s egress IPs.',
      },
    ],
  },
  {
    match: /slack/i,
    name: 'Slack',
    selfRegister: false,
    connect: ({ callbackUrl, scopes }) => [
      {
        text: 'Open api.slack.com/apps › Create New App › From a manifest, pick your workspace, and paste this manifest. It sets the callback URL and the User Token Scopes:',
        copy: JSON.stringify({ display_information: { name: 'CheckRail' }, oauth_config: { redirect_urls: [callbackUrl], scopes: { user: scopes } } }),
      },
      { text: 'Click Next › Create. In the app’s sidebar, open Agents and turn on Slack Model Context Protocol (MCP) Server.' },
      { text: 'Open Install App › Install to Workspace › Allow.' },
      { text: 'Open Basic Information › App Credentials. Copy the Client ID and Client Secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Only pre-approved Slack apps allowed',
        how: 'Slack › Tools & settings › Manage apps › App Management Settings: turn on Require app approval and choose Only allow pre-approved apps. Then approve the CheckRail app for MCP access.',
      },
      {
        title: 'No other MCP clients approved',
        how: 'Leave Claude, ChatGPT and other MCP clients unapproved, so they can’t reach Slack directly. The MCP-specific controls need Enterprise Grid or Enterprise+.',
      },
    ],
  },
  {
    // Work IQ MCP (catalog `microsoft-365`), checked against Microsoft Learn Nov 2026.
    match: /workiq\.svc\.cloud\.microsoft|microsoft-365/i,
    name: 'Microsoft 365',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'Once per tenant, a Global Administrator turns on Work IQ: run this in Azure CLI (or POST the same appId to /servicePrincipals in Graph Explorer). Work IQ also needs a Copilot Studio usage-based billing plan with your users assigned.', copy: 'az ad sp create --id fdcc1f02-fc51-4226-8753-f668596af7f7' },
      { text: 'In the Microsoft Entra admin center, open App registrations › New registration. Name it “CheckRail”, choose Accounts in this organizational directory only, set the redirect URI platform to Web, and paste:', copy: callbackUrl },
      { text: 'Open API permissions › Add a permission › APIs my organization uses, search for Work IQ, choose Delegated permissions › WorkIQAgent.Ask, and add it. Then click Grant admin consent.' },
      { text: 'Work IQ blocks creating, updating and deleting until your tenant’s policy allows it. To let agents make changes, enable them in the Work IQ MCP policy in the Microsoft 365 admin center.' },
      { text: 'Open Certificates & secrets › New client secret. Copy the Application (client) ID from Overview and the secret’s Value into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Users can’t consent to other apps',
        how: 'Entra admin center › Enterprise apps › Consent and permissions › User consent settings: Do not allow user consent. Other AI tools then can’t reach Work IQ without an admin.',
      },
      {
        title: 'Only assigned users can sign in to CheckRail',
        how: 'Entra admin center › Enterprise apps › CheckRail › Properties: set Assignment required to Yes, then add the users or groups who should have Microsoft 365 tools.',
      },
    ],
  },
  {
    match: /asana/i,
    name: 'Asana',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'Open app.asana.com/0/my-apps › Create new app. Name it “CheckRail”, choose MCP app as the app type, and click Create app.' },
      { text: 'Copy the Client ID and Client secret it shows into the fields below.' },
      { text: 'In the app’s sidebar, open OAuth › Add redirect URL, and paste:', copy: callbackUrl },
      { text: 'Open Manage distribution, choose Specific workspaces, select your workspace, and save. Then click Save OAuth app here.' },
    ],
    lockDown: [
      {
        title: 'CheckRail app limited to your workspace',
        how: 'Asana developer console › CheckRail › Manage distribution: keep Specific workspaces, with only yours selected.',
      },
      {
        title: 'Only approved apps allowed',
        how: 'In the Asana admin console, allow only apps you approve, and turn off personal access tokens where your plan lets you.',
      },
    ],
  },
  // Google Workspace MCP servers, checked against Google's docs Dec 2026: no dynamic registration.
  {
    match: /((gmail|calendar|drive|sheets|docs|slides|chat|tasks)mcp|people)\.googleapis\.com/i,
    name: 'Google Workspace',
    selfRegister: false,
    connect: ({ callbackUrl, scopes }) => [
      { text: 'In Google Cloud console, in a project your organization owns, enable the product’s API and its MCP API, for example Gmail API + Gmail MCP API or Google Sheets API + Sheets MCP API. Google Tasks needs only its MCP API, and Google Contacts only the People API.' },
      { text: 'Open Google Auth Platform › Branding and set up the consent screen. Under Audience choose Internal, so only your Workspace accounts can sign in.' },
      { text: 'Open Data Access › Add or remove scopes › Manually add scopes, and add:', copy: scopes.join(' ') },
      { text: 'Open Clients › Create client, choose Web application, and add this under Authorized redirect URIs:', copy: callbackUrl },
      ...(scopes.some((s) => s.endsWith('/chat.messages.create'))
        ? [{ text: 'To let agents post in Chat, open Google Chat API › Manage › Configuration, set App name to “Chat MCP”, add any avatar URL and a description, turn off Enable interactive features, and click Save.' }]
        : []),
      { text: 'On the same client, select Use this client for an AI-powered agent. Without it, Google refuses every tool call with “invalid token”.' },
      { text: 'Copy the Client ID and Client secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Consent screen audience is Internal',
        how: 'Google Auth Platform › Audience: Internal, so accounts outside your Workspace cannot use the CheckRail client.',
      },
      {
        title: 'Only trusted apps may access Workspace data',
        how: 'Google Admin console › Security › Access and data control › API controls: mark the CheckRail client Trusted and restrict unconfigured third-party apps.',
      },
    ],
  },
  {
    match: /mcp\.hubspot\.com/i,
    name: 'HubSpot',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In your HubSpot developer account, open Development › MCP Auth Apps and click Create MCP auth app. Name it “CheckRail”.' },
      { text: 'Add this as its Redirect URL:', copy: callbackUrl },
      { text: 'Copy the Client ID and Client secret from the app’s details page into the fields below, and click Save OAuth app. HubSpot picks the scopes from the server’s tools, so leave scopes empty.' },
    ],
    lockDown: [
      {
        title: 'Sensitive data setting reviewed',
        how: 'HubSpot › Settings › Account defaults: with sensitive data on, HubSpot blocks MCP access to calls, emails, meetings, notes and tasks. Decide whether that is what you want.',
      },
    ],
  },
  {
    match: /mcp\.box\.com/i,
    name: 'Box',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In the Box Admin Console, open Integrations, search for Box MCP server, and click Configure.' },
      { text: 'Under Additional configuration, click Add integration credentials, name it “CheckRail”, and paste this as the Redirect URI:', copy: callbackUrl },
      { text: 'Under Scopes, keep Manage AI selected and add the content access you want members to have.' },
      { text: 'Save, expand the entry, and copy the Client ID and Client secret into the fields below. Then click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Box MCP tools reviewed',
        how: 'Box Admin Console › Integrations › Box MCP server tab: some tools are off by default. Turn on only the ones you want, in addition to the policy here.',
      },
    ],
  },
  {
    match: /api\.salesforce\.com\/platform\/mcp/i,
    name: 'Salesforce',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In Salesforce Setup, open API Catalog › MCP Servers and turn on the server this connector uses (for example sobject-all). Servers are off by default.' },
      { text: 'Search Setup for External Client App Manager and click New External Client App. Connected Apps are not supported.' },
      { text: 'Under API (Enable OAuth Settings), tick Enable OAuth and paste this as the Callback URL:', copy: callbackUrl },
      { text: 'Add the scopes mcp_api and refresh_token, offline_access. Tick Issue JWT-based access tokens for named users and Require PKCE.' },
      { text: 'Save, copy the Consumer Key and Secret into the fields below, and click Save OAuth app. A new app can take up to 30 minutes to start working.' },
    ],
    lockDown: [
      {
        title: 'CheckRail app limited to approved users',
        how: 'External Client App › Policies: set Permitted users to “Admin approved users are pre-authorized” and assign the permission sets that may use it.',
      },
    ],
  },
  {
    match: /mcp\.zoom\.us/i,
    name: 'Zoom',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In the Zoom App Marketplace, open Develop › Build app, choose General app, and pick user-managed OAuth.' },
      { text: 'Paste this as the OAuth redirect URL:', copy: callbackUrl },
      { text: 'Under Scopes, add the scopes listed for each tool on Zoom’s MCP server docs page.' },
      { text: 'Copy the Client ID and Client secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'CheckRail app kept internal',
        how: 'Zoom App Marketplace › CheckRail: keep the app unpublished (account-level only), so only your account can authorize it.',
      },
    ],
  },
  // The next entries were checked against vendor docs Dec 2026; no sign-in was tried.
  {
    match: /datadoghq\.(com|eu)/i,
    name: 'Datadog',
    selfRegister: true,
    afterRegister: ({ callbackUrl }) => [
      { text: 'In Datadog, open Organization Settings › MCP OAuth Redirect URLs, paste this URL, and click Add URL. Sign-in fails until it is there:', copy: callbackUrl },
      { text: 'Members need the MCP Read permission, and MCP Write for tools that change things. The Datadog Standard Role has both; add them to custom roles.' },
    ],
    lockDown: [
      {
        title: 'Only CheckRail’s redirect URL allowed',
        how: 'Datadog › Organization Settings › MCP OAuth Redirect URLs: remove URLs for other AI tools you don’t want reaching Datadog directly.',
      },
    ],
  },
  {
    match: /bigquery\.googleapis\.com/i,
    name: 'BigQuery',
    selfRegister: false,
    connect: ({ callbackUrl, scopes }) => [
      { text: 'In Google Cloud console, in a project your organization owns, enable the BigQuery API.' },
      { text: 'Open IAM and give the people who will use it these roles: MCP Tool User, BigQuery Job User and BigQuery Data Viewer.' },
      { text: 'Open Google Auth Platform › Branding and set up the consent screen. Under Audience choose Internal, so only your Workspace accounts can sign in.' },
      { text: 'Open Data Access › Add or remove scopes › Manually add scopes, and add:', copy: scopes.join(' ') || 'https://www.googleapis.com/auth/bigquery' },
      { text: 'Open Clients › Create client, choose Web application, and add this under Authorized redirect URIs:', copy: callbackUrl },
      { text: 'Copy the Client ID and Client secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Consent screen audience is Internal',
        how: 'Google Auth Platform › Audience: Internal, so accounts outside your Workspace cannot use the CheckRail client.',
      },
      {
        title: 'MCP Tool User role limited to the people who need it',
        how: 'Google Cloud console › IAM: grant MCP Tool User only to those members. Without it, no MCP tool call succeeds.',
      },
    ],
  },
  {
    match: /mcp\.(eu\.)?pagerduty\.com/i,
    name: 'PagerDuty',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In PagerDuty, open Integrations › Developer Tools › App Registration › New App. Name it “CheckRail”.' },
      { text: 'Open the app, add OAuth under Functionality, and choose Classic User OAuth with write access. For read-only tools, choose read access and set this connector’s scope to read.' },
      { text: 'Add this as the redirect URL, and save:', copy: callbackUrl },
      { text: 'Copy the Client ID and Client Secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Other PagerDuty MCP apps removed',
        how: 'PagerDuty: remove installed apps for other AI tools, such as VS Code and Claude Code, that you don’t want reaching PagerDuty directly.',
      },
    ],
  },
  {
    match: /api\.xero\.com\/mcp/i,
    name: 'Xero',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In the Xero Developer portal (developer.xero.com), create an app that uses OAuth 2.0 with PKCE. Custom Connection apps don’t work here. On Xero’s free plan the app reaches the demo organisation only.' },
      { text: 'Add this as its redirect URI:', copy: callbackUrl },
      { text: 'Copy the Client ID into the field below, leave Client secret empty (a PKCE app has none), and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Other connected apps reviewed',
        how: 'Xero › Settings › Connected apps: disconnect AI tools you don’t want reaching Xero directly.',
      },
    ],
  },
  {
    match: /mcp\.frontapp\.com/i,
    name: 'Front',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In Front, open Settings › Company › Developer and create an app. Name it “CheckRail”.' },
      { text: 'In its Features tab, click Add feature and select Front MCP. Add this as the redirect URL:', copy: callbackUrl },
      { text: 'Under Resource permissions, choose the narrowest set members need (read, write, send), and save. After changing it later, members must connect again.' },
      { text: 'Copy the Client ID and Client secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'Front app permissions reviewed',
        how: 'Front › Settings › Company › Developer › CheckRail: keep only the resource permissions you want AI tools to have.',
      },
    ],
  },
  {
    match: /mcp\.gong\.io/i,
    name: 'Gong',
    selfRegister: false,
    connect: ({ callbackUrl }) => [
      { text: 'In Gong, open Admin center › Settings › MCP (under Ecosystem) › MCP servers › New MCP server integration. Name it “CheckRail”.' },
      { text: 'Paste this as the Redirect URI:', copy: callbackUrl },
      { text: 'Set Registration type to Manual and Authorization context to Personal access, so each member sees only what they can see in Gong. Neither can be changed after you save.' },
      { text: 'Click Save, copy the Client ID and Client Secret into the fields below, and click Save OAuth app.' },
    ],
    lockDown: [
      {
        title: 'No other Gong MCP integrations',
        how: 'Gong › Admin center › Settings › MCP › MCP servers: remove integrations for other AI tools, above all any with Automatic registration.',
      },
    ],
  },
]

export function lockInFor(url: string, slug: string) {
  // The URL decides; an id is free text, and a Slack copy called slack-github is still Slack.
  return PROVIDERS.find((p) => p.match.test(url)) ?? PROVIDERS.find((p) => p.match.test(slug))
}

/** Where to turn off a vendor's own connector, per hosted AI tool. Menu names move between vendor releases. */
const BUILT_IN_CONNECTORS = ['Claude: Organization settings › Connectors', 'ChatGPT: Workspace settings › Connectors', 'Any other hosted AI tool your organization uses']

/** Setting up an OAuth app by hand: the provider's own steps, or generic ones. */
function connectSteps(server: Pick<ServerRow, 'url' | 'serverId' | 'scopes'>, callbackUrl: string): Step[] {
  const known = lockInFor(server.url, server.serverId)
  if (known?.connect) return known.connect({ callbackUrl, scopes: server.scopes })
  return [
    { text: 'In the provider’s developer settings, create an OAuth app and paste this as its callback (redirect) URL:', copy: callbackUrl },
    { text: 'Copy its Client ID and secret into the fields below, and click Save OAuth app.' },
  ]
}

/** What is still left at the provider once CheckRail registered itself (Atlassian: the domain allowlist). */
export function afterRegisterSteps(server: Pick<ServerRow, 'url' | 'serverId' | 'scopes'>, callbackUrl: string): Step[] {
  return lockInFor(server.url, server.serverId)?.afterRegister?.({ callbackUrl, scopes: server.scopes }) ?? []
}

/** The lock-down items an admin can tick, ending with the one every provider shares. */
export function lockDownItems(url: string, slug: string, name: string): LockItem[] {
  const known = lockInFor(url, slug)
  const provider = known?.name ?? name
  return [
    ...(known?.lockDown ?? [
      {
        title: 'Only this OAuth app allowed',
        how: `At ${provider}, allow only this OAuth app, and turn off personal API tokens and other app approvals where ${provider} lets you.`,
      },
    ]),
    {
      title: `${provider}’s own connector turned off in hosted AI tools`,
      how: `Otherwise people reach ${provider} directly and go around CheckRail. Turn it off in:`,
      where: BUILT_IN_CONNECTORS,
    },
  ]
}

/** Sign-in is set up: says plainly whether CheckRail registered itself or uses the org's own app. */
export function SignInReady({ provider, source, onChange }: { provider: string; source: string; onChange: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-[10px] border border-allowed-line bg-allowed-soft px-4 py-3.5">
      <span className="badge b-allow">ready</span>
      <span className="min-w-[240px] flex-1">
        {source === 'admin'
          ? `Your ${provider} OAuth app is saved and its secret encrypted.`
          : `CheckRail registered itself with ${provider}. There is no app to create or secret to keep.`}
      </span>
      <button type="button" className="btn btn-sm" onClick={onChange}>
        {source === 'admin' ? 'Change app' : 'Use your own OAuth app'}
      </button>
    </div>
  )
}

/** Numbered steps, with a copy field under any value to paste. */
export function SetupSteps({ id, steps }: { id: string; steps: Step[] }) {
  return (
    <ol className="m-0 flex flex-col gap-3 pl-[18px] text-[14px]">
      {steps.map((step, i) => (
        <li key={step.text}>
          <span>{step.text}</span>
          {step.copy ? (
            <div className="mt-1.5">
              <CopyField id={`${id}-step${i}`} value={step.copy} />
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  )
}

/**
 * Lock-down at the provider, done after sign-in works. CheckRail can't check these,
 * so an admin ticks each one; ticks feed the risk report. Without an OAuth app (`canConfirm` false)
 * it shows the instructions only.
 */
export function LockDownPanel({
  slug,
  url,
  name,
  initial,
  canConfirm,
  providerSide = true,
  onChange,
  onError,
}: {
  slug: string
  url: string
  name: string
  initial: string[]
  canConfirm: boolean
  /** False for connectors without per-member OAuth: only the AI-tool step applies. */
  providerSide?: boolean
  onChange?: () => void
  onError: (message: string) => void
}) {
  const [confirmed, setConfirmed] = useState(initial)
  const [busy, setBusy] = useState(false)
  const items = lockDownItems(url, slug, name)
  const provider = lockInFor(url, slug)?.name ?? name

  async function toggle(title: string, on: boolean) {
    // Ticks from older wordings are dropped on the next save, so the risk report only lists current items.
    const titles = new Set(items.map((i) => i.title))
    const next = on ? [...confirmed.filter((t) => titles.has(t)), title] : confirmed.filter((t) => t !== title && titles.has(t))
    setBusy(true)
    try {
      await apiFetch(`/v1/upstream-oauth-apps/${encodeURIComponent(slug)}/lockdown`, { method: 'PUT', body: JSON.stringify({ confirmed: next }) })
      setConfirmed(next)
      onChange?.()
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      onError(detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  const row = (item: LockItem, n: number) => {
    const on = confirmed.includes(item.title)
    return (
      <li key={item.title} className={`flex gap-3.5 rounded-[10px] border px-4 py-3.5 ${on ? 'border-allowed-line bg-allowed-soft' : 'border-border'}`}>
        <span className={`num flex-none ${on ? 'num-done' : ''}`}>{on ? '✓' : n}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <b className="font-medium">{item.title}</b>
          <span className="text-[13px] text-muted-foreground">{item.how}</span>
          {item.where ? (
            <ul className="m-0 flex flex-col gap-0.5 pl-[18px] text-[13px] text-muted-foreground">
              {item.where.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}
        </div>
        {canConfirm ? (
          <label className="flex flex-none cursor-pointer items-start gap-2 pt-0.5 text-[13px]">
            <input type="checkbox" aria-label={`Done: ${item.title}`} checked={on} disabled={busy} onChange={() => void toggle(item.title, !on)} />
            Done
          </label>
        ) : null}
      </li>
    )
  }

  const provided = providerSide ? items.slice(0, -1) : []
  const builtIn = items.at(-1)!
  const shown = [...provided, builtIn]
  const done = shown.filter((i) => confirmed.includes(i.title)).length
  return (
    <div className="flex flex-col gap-6">
      {canConfirm ? (
        <div className="flex items-center gap-3 text-[13px] text-muted-foreground">
          <span className={done === shown.length ? 'badge b-allow' : 'badge b-pend'}>
            {done} of {shown.length} done
          </span>
          CheckRail can’t check these itself. Tick each one as you finish it, so the risk report shows it.
        </div>
      ) : null}
      {provided.length ? (
      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-0.5">
          <b className="flex items-center gap-2">
            <ShieldAlert className="size-4 text-credential" aria-hidden />
            At {provider}
          </b>
          <span className="text-[13px] text-muted-foreground">So this app is the only way AI tools reach {provider}.</span>
        </div>
        <ol className="m-0 flex list-none flex-col gap-2 p-0">{provided.map((item, i) => row(item, i + 1))}</ol>
      </section>
      ) : null}
      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-0.5">
          <b>In your AI tools</b>
          <span className="text-[13px] text-muted-foreground">Optional, but without it people can still go around CheckRail.</span>
        </div>
        <ol className="m-0 flex list-none flex-col gap-2 p-0">{row(builtIn, provided.length + 1)}</ol>
      </section>
    </div>
  )
}

export function CopyField({ id, label, value }: { id: string; label?: string; value: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div>
      {label ? (
        <label className="label" htmlFor={id}>
          {label}
        </label>
      ) : null}
      <div className="flex gap-2">
        <input id={id} className="input mono text-[13px]" readOnly value={value} aria-label={label ? undefined : 'Value to paste'} />
        <button
          type="button"
          className="btn"
          aria-label={label ? `Copy ${label.split(' —')[0]!.toLowerCase()}` : 'Copy value'}
          onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  )
}

/**
 * The org's OAuth app for one `auth: oauth` connector. Where the provider allows it,
 * CheckRail registers itself on open and there is nothing to create; otherwise, or if that fails,
 * click-by-click steps for an app the org creates. The secret is write-only: never shown again.
 */
export function SignInSetup({
  server,
  callbackUrl,
  onSaved,
  onError,
  onCancel,
}: {
  server: ServerRow
  callbackUrl: string
  onSaved: (message: string) => Promise<void>
  onError: (message: string) => void
  onCancel?: () => void
}) {
  const [clientId, setClientId] = useState(server.app?.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [manual, setManual] = useState(false)
  const [authorizationEndpoint, setAuthorizationEndpoint] = useState(server.app?.authorizationEndpoint ?? '')
  const [tokenEndpoint, setTokenEndpoint] = useState(server.app?.tokenEndpoint ?? '')
  const [busy, setBusy] = useState(false)
  const known = lockInFor(server.url, server.serverId)
  const provider = known?.name ?? server.displayName
  const canRegister = known?.selfRegister !== false
  // Registering on open only for a connector with no app yet; editing an existing app stays by hand.
  const [registering, setRegistering] = useState(canRegister && !server.app)
  const [registerFailed, setRegisterFailed] = useState<string | null>(null)
  const started = useRef(false)

  const path = `/v1/upstream-oauth-apps/${encodeURIComponent(server.serverId)}`
  const id = server.serverId

  async function register() {
    setRegistering(true)
    setRegisterFailed(null)
    try {
      await apiFetch(`${path}/register`, { method: 'POST', body: '{}' })
      await onSaved(`${server.displayName}: CheckRail registered itself with ${provider}.`)
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      setRegisterFailed(detail ?? (err instanceof Error ? err.message : 'Registration failed'))
    } finally {
      setRegistering(false)
    }
  }

  useEffect(() => {
    if (started.current || !registering) return
    started.current = true
    void register()
  }, []) // once, on open

  async function run(action: () => Promise<string>) {
    setBusy(true)
    try {
      await onSaved(await action())
      setClientSecret('')
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      onError(detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  if (registering) {
    return (
      <div className="flex items-center gap-3 rounded-[10px] border border-border px-4 py-3.5" role="status">
        <span className="size-2.5 animate-pulse rounded-full bg-allowed" aria-hidden />
        Registering CheckRail with {provider}. No app to create on your side…
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5">
      {registerFailed ? (
        <div className="rounded-[10px] border border-credential-line bg-credential-soft px-4 py-3.5 text-[14px]">
          {provider} didn’t accept automatic registration ({registerFailed}). Create an OAuth app there instead:
        </div>
      ) : null}
      <div className="flex flex-col gap-3">
        <b>Create the OAuth app at {provider}</b>
        <SetupSteps id={id} steps={connectSteps(server, callbackUrl)} />
      </div>
      <div className="flex max-w-[560px] flex-col gap-4">
        <div>
          <label className="label" htmlFor={`${id}-cid`}>
            Client ID
          </label>
          <input id={`${id}-cid`} className="input mono text-[13px]" value={clientId} onChange={(e) => setClientId(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor={`${id}-sec`}>
            Client secret
          </label>
          <input
            id={`${id}-sec`}
            className="input mono border-credential-line text-[13px]"
            type="password"
            autoComplete="off"
            placeholder={server.app?.secretConfigured ? '•••••••• (stored — leave empty to keep)' : ''}
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
          />
          <span className="mt-1.5 block text-xs text-muted-foreground">Encrypted on save. Nobody can view it again — you can rotate it.</span>
        </div>
        {manual ? (
          <div className="flex flex-col gap-3">
            <div>
              <label className="label" htmlFor={`${id}-authz`}>
                Authorization endpoint
              </label>
              <input id={`${id}-authz`} className="input mono text-[13px]" value={authorizationEndpoint} onChange={(e) => setAuthorizationEndpoint(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor={`${id}-token`}>
                Token endpoint
              </label>
              <input id={`${id}-token`} className="input mono text-[13px]" value={tokenEndpoint} onChange={(e) => setTokenEndpoint(e.target.value)} />
            </div>
          </div>
        ) : (
          <span className="text-[13px] text-muted-foreground">
            Endpoints are discovered from the server.{' '}
            <button type="button" className="text-allowed underline-offset-4 hover:underline" onClick={() => setManual(true)}>
              Set them by hand
            </button>
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !clientId.trim()}
          onClick={() =>
            void run(async () => {
              const authz = manual ? authorizationEndpoint.trim() : ''
              const token = manual ? tokenEndpoint.trim() : ''
              if (!authz !== !token) throw new Error('Fill in both endpoints, or leave both empty to discover them.')
              await apiFetch(path, {
                method: 'PUT',
                body: JSON.stringify({
                  clientId: clientId.trim(),
                  ...(clientSecret ? { clientSecret } : {}),
                  ...(authz ? { authorizationEndpoint: authz, tokenEndpoint: token } : {}),
                }),
              })
              return `${server.displayName}: OAuth app saved.`
            })
          }
        >
          Save OAuth app
        </button>
        {canRegister ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void register()}>
            {registerFailed ? 'Try automatic registration again' : 'Register automatically instead'}
          </button>
        ) : null}
        {server.app && onCancel ? (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Org-shared OAuth `client_credentials` app for a connector. The gateway
 * fetches and caches an org-level token using this client ID and secret.
 */
export function ClientCredentialsSetup({
  server,
  onSaved,
  onError,
  onCancel,
}: {
  server: ServerRow
  onSaved: (message: string) => Promise<void>
  onError: (message: string) => void
  onCancel?: () => void
}) {
  const [clientId, setClientId] = useState(server.app?.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [manual, setManual] = useState(false)
  const [tokenEndpoint, setTokenEndpoint] = useState(server.app?.tokenEndpoint ?? '')
  const [busy, setBusy] = useState(false)

  async function run(action: () => Promise<string>) {
    setBusy(true)
    try {
      await onSaved(await action())
      setClientSecret('')
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      onError(detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  const path = `/v1/upstream-oauth-apps/${encodeURIComponent(server.serverId)}`
  const id = server.serverId
  return (
    <div className="flex flex-col gap-5">
      <div className="flex max-w-[520px] flex-col gap-4">
        <div>
          <label className="label" htmlFor={`${id}-cc-cid`}>
            Client ID
          </label>
          <input id={`${id}-cc-cid`} className="input mono text-[13px]" value={clientId} onChange={(e) => setClientId(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor={`${id}-cc-sec`}>
            Client secret
          </label>
          <input
            id={`${id}-cc-sec`}
            className="input mono border-credential-line text-[13px]"
            type="password"
            autoComplete="off"
            aria-describedby={`${id}-cc-sec-help`}
            placeholder={server.app?.secretConfigured ? '•••••••• (stored — leave empty to keep)' : ''}
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
          />
          <span id={`${id}-cc-sec-help`} className="mt-1.5 block text-xs text-muted-foreground">
            Encrypted on save. Nobody can view it again — you can rotate it.
          </span>
        </div>
        {manual ? (
          <div>
            <label className="label" htmlFor={`${id}-cc-token`}>
              Token endpoint
            </label>
            <input
              id={`${id}-cc-token`}
              className="input mono text-[13px]"
              placeholder="https://auth.example.com/oauth/token"
              value={tokenEndpoint}
              onChange={(e) => setTokenEndpoint(e.target.value)}
            />
          </div>
        ) : (
          <span className="text-[13px] text-muted-foreground">
            Token endpoint is discovered from the server.{' '}
            <button type="button" className="text-allowed underline-offset-4 hover:underline" onClick={() => setManual(true)}>
              Set it by hand
            </button>
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !clientId.trim() || (!server.app?.secretConfigured && !clientSecret.trim())}
          onClick={() =>
            void run(async () => {
              const token = manual ? tokenEndpoint.trim() : ''
              await apiFetch(path, {
                method: 'PUT',
                body: JSON.stringify({
                  clientId: clientId.trim(),
                  ...(clientSecret ? { clientSecret } : {}),
                  ...(token ? { tokenEndpoint: token } : {}),
                }),
              })
              return `${server.displayName}: client credentials saved.`
            })
          }
        >
          Save client credentials
        </button>
        {server.app && onCancel ? (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  )
}

type HeaderScheme = 'bearer' | 'basic' | 'other'

const SCHEMES: { value: HeaderScheme; label: string; hint: string }[] = [
  { value: 'bearer', label: 'Bearer token', hint: 'API token or personal access token' },
  { value: 'basic', label: 'Username & password', hint: 'HTTP Basic auth' },
  { value: 'other', label: 'API key header', hint: 'X-API-Key or any header name' },
]

/** RFC 7617: base64 of `user:pass` as UTF-8 (btoa alone throws on non-Latin-1). */
const basicAuth = (user: string, pass: string) => `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${user}:${pass}`)))}`

/**
 * Org-shared request headers (`auth: static_headers`): the saved headers
 * as a list (names only — values are write-only), each replaceable or removable,
 * and a form that adds one header at a time (Bearer, Basic built here so nobody
 * hand-encodes base64, or any named header). The API merges by name.
 */
export function HeadersSetup({
  slug,
  displayName,
  existingNames,
  frozen = false,
  credential,
  onSaved,
  onError,
}: {
  slug: string
  displayName: string
  existingNames: string[]
  /** A template's credential form (e.g. Mailjet: Basic with API key + secret key): the form starts there, with its labels. */
  credential?: SharedCredential
  /** Reviewed (not draft): values rotate, the header names stay (ADR-0022). */
  frozen?: boolean
  onSaved: (message: string) => Promise<void>
  onError: (message: string) => void
}) {
  const [adding, setAdding] = useState(existingNames.length === 0)
  const authScheme: HeaderScheme = credential?.scheme ?? 'bearer'
  const defaultName = credential?.scheme === 'other' ? credential.header : 'X-API-Key'
  const [scheme, setScheme] = useState<HeaderScheme>(authScheme)
  const [name, setName] = useState(defaultName)
  const [secret, setSecret] = useState('')
  const [username, setUsername] = useState('')
  const [confirming, setConfirming] = useState<string | null>(null)
  const [reveal, setReveal] = useState(false)
  const [busy, setBusy] = useState(false)

  const headerName = scheme === 'other' ? name.trim() : 'Authorization'
  const replacing = existingNames.find((n) => n.toLowerCase() === headerName.toLowerCase())
  // null until every field the type needs is filled in.
  const header: Record<string, string> | null = (() => {
    if (scheme === 'bearer') {
      const t = secret.trim().replace(/^bearer\s+/i, '')
      return t ? { Authorization: `Bearer ${t}` } : null
    }
    if (scheme === 'basic') return username && secret ? { Authorization: basicAuth(username, secret) } : null
    return headerName && secret.trim() ? { [headerName]: secret.trim() } : null
  })()

  function startForm(forName?: string) {
    // Adding beside a saved Authorization means another header, not replacing it.
    const hasAuth = existingNames.some((n) => n.toLowerCase() === 'authorization')
    const auth = forName ? forName.toLowerCase() === 'authorization' : !hasAuth
    // A named-header template (e.g. X-API-Key) opens on that header unless an existing one is picked.
    const preset = !forName && credential?.scheme === 'other'
    setScheme(preset || !auth ? 'other' : authScheme === 'other' ? 'bearer' : authScheme)
    setName(forName && !auth ? forName : defaultName)
    setSecret('')
    setUsername('')
    setReveal(false)
    setAdding(true)
  }

  async function patch(body: { headers?: Record<string, string>; remove?: string[] }, message: string) {
    setBusy(true)
    try {
      await apiFetch(`/v1/connectors/${encodeURIComponent(slug)}/headers`, { method: 'PATCH', body: JSON.stringify(body) })
      setSecret('')
      setUsername('')
      setReveal(false)
      setConfirming(null)
      setAdding(false)
      await onSaved(message)
    } catch (err) {
      const detail = err instanceof ApiError ? (err.body as { detail?: string } | undefined)?.detail : undefined
      onError(detail ?? (err instanceof Error ? err.message : 'Request failed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex max-w-[640px] flex-col gap-4">
      {existingNames.length > 0 ? (
        <ul className="card m-0 flex list-none flex-col p-0" aria-label="Saved headers">
          {existingNames.map((n, i) => (
            <li key={n} className={`flex flex-wrap items-center gap-3 px-4 py-3 ${i > 0 ? 'border-t border-border' : ''}`}>
              <span className="mono min-w-[140px] text-[13px] font-medium">{n}</span>
              <span className="mono flex-1 text-[13px] text-muted-foreground">••••••••</span>
              <span className="badge b-key">encrypted</span>
              {confirming === n ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => void patch({ remove: [n] }, `${displayName}: ${n} removed.`)}
                  >
                    {existingNames.length === 1 ? 'Remove — calls will fail' : 'Confirm remove'}
                  </button>
                  <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirming(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={() => startForm(n)}>
                    Replace
                  </button>
                  {frozen ? null : (
                    <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setConfirming(n)}>
                      Remove
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {adding ? (
        <form
          className="card flex flex-col gap-4 p-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (header) void patch({ headers: header }, `${displayName}: ${headerName} ${replacing ? 'replaced' : 'added'}.`)
          }}
        >
          <b className="font-medium">{replacing ? `Replace ${replacing}` : existingNames.length ? 'Add a header' : 'Add the credential'}</b>
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Credential type">
            {/* Frozen: Bearer and Basic both send Authorization; a named header keeps its name. */}
            {SCHEMES.filter((o) => !frozen || (o.value === 'other') === (scheme === 'other')).map((o) => (
              <label
                key={o.value}
                className={`pick cursor-pointer flex-col items-start gap-0.5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 ${scheme === o.value ? 'pick-on' : ''}`}
              >
                <input
                  type="radio"
                  name={`${slug}-hdr-scheme`}
                  className="sr-only"
                  checked={scheme === o.value}
                  onChange={() => setScheme(o.value)}
                />
                <b className="text-sm font-medium">{o.label}</b>
                <span className="text-xs text-muted-foreground">{o.hint}</span>
              </label>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {scheme === 'basic' ? (
              <div>
                <label className="label" htmlFor={`${slug}-hdr-user`}>
                  {credential?.scheme === 'basic' ? credential.labels[0] : 'Username'}
                </label>
                <input
                  id={`${slug}-hdr-user`}
                  className="input mono text-[13px]"
                  autoComplete="off"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
            ) : null}
            {scheme === 'other' ? (
              <div>
                <label className="label" htmlFor={`${slug}-hdr-name`}>
                  Header name
                </label>
                <input
                  id={`${slug}-hdr-name`}
                  className="input mono text-[13px]"
                  disabled={frozen}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            ) : null}
            <div className={scheme === 'bearer' ? 'sm:col-span-2' : ''}>
              <label className="label" htmlFor={`${slug}-hdr-secret`}>
                {scheme === credential?.scheme ? (credential.scheme === 'basic' ? credential.labels[1] : credential.label) : scheme === 'bearer' ? 'Token' : scheme === 'basic' ? 'Password' : 'API key'}
              </label>
              <div className="flex gap-2">
                <input
                  id={`${slug}-hdr-secret`}
                  className="input mono border-credential-line text-[13px]"
                  type={reveal ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby={`${slug}-hdr-help`}
                  placeholder={scheme === 'bearer' ? 'Paste the token' : ''}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
                <button type="button" className="btn" aria-pressed={reveal} onClick={() => setReveal((r) => !r)}>
                  {reveal ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>
          </div>
          <div id={`${slug}-hdr-help`} className="flex flex-col gap-1 rounded-lg border border-border bg-secondary px-3 py-2.5">
            <span className="text-xs text-muted-foreground">
              Every call to {displayName} will send{replacing ? ` (replacing the saved ${replacing})` : ''}
            </span>
            <code className="mono text-[13px] break-all">
              {headerName || 'Header-Name'}: {scheme === 'bearer' ? 'Bearer ' : scheme === 'basic' ? 'Basic ' : ''}
              <span className="text-muted-foreground">{scheme === 'basic' ? `base64(${username || 'username'}:••••)` : '••••••••'}</span>
            </code>
            <span className="text-xs text-muted-foreground">Encrypted on save and added by the CheckRail gateway. Nobody can view it again.</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn btn-primary" disabled={busy || !header}>
              {replacing ? `Replace ${replacing}` : 'Save header'}
            </button>
            {existingNames.length > 0 ? (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAdding(false)}>
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : frozen ? (
        <span className="text-[13px] text-muted-foreground">Reviewed connectors keep their headers. Replace a value to rotate it.</span>
      ) : existingNames.length < 20 ? (
        <button type="button" className="btn btn-sm self-start" disabled={busy} onClick={() => startForm()}>
          + Add header
        </button>
      ) : null}
    </div>
  )
}
