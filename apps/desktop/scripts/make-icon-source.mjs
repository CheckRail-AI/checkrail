// Programmatic asset pipeline: composites the transparent master logo on a premium, custom navy-and-white squircle plate for system launchers.
// Re-run: npm run icon
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = join(__dirname, '..', '..', '..')

// Scan candidate paths for the original transparent asset
const assetPaths = [
  join(rootDir, 'assets', 'main-logo.png'),
  join(process.cwd(), 'assets', 'main-logo.png'),
  join(__dirname, '..', '..', 'assets', 'main-logo.png')
]

let assetPath = null
for (const p of assetPaths) {
  if (existsSync(p)) {
    assetPath = p
    break
  }
}

if (!assetPath) {
  console.error('Error: Could not locate assets/main-logo.png in any search path:', assetPaths)
  process.exit(1)
}

const outPath = join(__dirname, '..', 'icon-source.png')

console.log(`Loading transparent main-logo asset from: ${assetPath}`)

try {
  // 1. Generate a vector-sharp 1024x1024 backplate SVG with a deep sapphire-to-navy radial gradient and a clean white border
  const backplateSvg = `
    <svg width="1024" height="1024" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <!-- Deep sapphire (#0a2542) in the center to space-navy (#03101d) at the outer edge -->
        <radialGradient id="bg-grad" cx="50%" cy="50%" r="50%" fx="50%" fy="50%">
          <stop offset="0%" stop-color="#0a2542" />
          <stop offset="100%" stop-color="#03101d" />
        </radialGradient>
      </defs>

      <!-- Rounded squircle backplate with a corner radius of 200px (standard app icon look) -->
      <rect x="72" y="72" width="880" height="880" rx="200" fill="url(#bg-grad)" />
      
      <!-- Premium bold white border to give a glistening modern outline -->
      <rect x="72" y="72" width="880" height="880" rx="200" fill="none" stroke="#ffffff" stroke-width="24" />
    </svg>
  `

  const backplateBuffer = Buffer.from(backplateSvg)

  // 2. Scale the transparent logo to fit inside the squircle plate (preserving natural aspect ratio)
  const meta = await sharp(assetPath).metadata()
  const logoHeight = 620
  const logoWidth = Math.round(logoHeight * ((meta.width || 440) / (meta.height || 504)))
  
  const scaledLogoBuffer = await sharp(assetPath)
    .resize(logoWidth, logoHeight, {
      fit: 'fill',
      kernel: sharp.kernel.lanczos3
    })
    .toBuffer()

  // 3. Composite the scaled transparent logo centered horizontally and vertically
  const left = Math.round((1024 - logoWidth) / 2)
  const top = Math.round((1024 - logoHeight) / 2)

  await sharp(backplateBuffer)
    .composite([
      {
        input: scaledLogoBuffer,
        left: left,
        top: top
      }
    ])
    .png()
    .toFile(outPath)

  console.log(`Successfully composited and wrote pixel-perfect CheckRail master launcher icon source: ${outPath}`)
} catch (err) {
  console.error('Failed to composite and build launcher icon source:', err)
  process.exit(1)
}
