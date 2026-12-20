import nodemailer from 'nodemailer'
import { env } from '../env.js'
import { encode } from './page-shell.js'

export interface Mail {
  to: string
  subject: string
  text: string
  html: string
}

/** Whether mail leaves the API. Off = callers show the link in the console instead. */
export const emailEnabled = !!env.smtp

const transport = env.smtp
  ? nodemailer.createTransport({
      pool: true,
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.password } : undefined,
    })
  : null

/**
 * Sends through SMTP, or logs recipient and subject only when SMTP is off:
 * bodies carry invite and reset links, which never go to logs.
 */
export async function sendMail(mail: Mail): Promise<'sent' | 'logged'> {
  if (!transport || !env.smtp) {
    console.log(`[mail] not sent (SMTP off): to=${mail.to} subject=${JSON.stringify(mail.subject)}`)
    return 'logged'
  }
  await transport.sendMail({ from: env.smtp.from, ...mail })
  return 'sent'
}

function layout(lines: string[], action: { label: string; url: string }): Pick<Mail, 'text' | 'html'> {
  return {
    text: [...lines, '', `${action.label}: ${action.url}`].join('\n'),
    html: `${lines.map((l) => `<p>${encode(l)}</p>`).join('')}<p><a href="${encode(action.url)}">${encode(action.label)}</a></p>`,
  }
}

export function invitationMail(to: string, organizationName: string, link: string, expiresAt: Date): Mail {
  return {
    to,
    subject: `You're invited to ${organizationName} on CheckRail`,
    ...layout(
      [
        `You've been invited to join ${organizationName} on CheckRail, which manages the AI tools on your work laptop.`,
        'Accept the invitation, then install the CheckRail Agent and sign in with this email.',
        `The link works until ${expiresAt.toUTCString()}.`,
      ],
      { label: 'Accept invitation', url: link },
    ),
  }
}

export function signInMail(to: string, link: string, minutes: number): Mail {
  return {
    to,
    subject: 'Sign in to CheckRail',
    ...layout(
      [
        'Use this link to sign in to CheckRail. CheckRail has no passwords.',
        `The link works once, for ${minutes} minutes. If you did not ask for it, ignore this email.`,
      ],
      { label: 'Sign in', url: link },
    ),
  }
}

export function accessRequestMail(to: string, organizationName: string, requester: string, link: string): Mail {
  return {
    to,
    subject: `${requester} asked to join ${organizationName} on CheckRail`,
    ...layout(
      [
        `${requester} tried to set up CheckRail for your company's domain and asked to join ${organizationName} instead.`,
        'If you know them, invite them from People. Otherwise ignore this email.',
      ],
      { label: 'Open People', url: link },
    ),
  }
}
