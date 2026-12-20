import type { MetadataRoute } from 'next'

// Allow crawling so search engines observe the `X-Robots-Tag: noindex, nofollow`
// header and <meta name="robots"> directive and drop any discovered admin URLs
// instead of indexing snippet-less links.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/' },
  }
}
