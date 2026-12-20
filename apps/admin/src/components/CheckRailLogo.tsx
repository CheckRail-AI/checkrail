'use client'

interface CheckRailLogoProps {
  variant?: 'icon' | 'horizontal' | 'stacked'
  className?: string
  size?: number | string
}

// Flat Hex Check-Rail vector mark (512x512 coordinate space, cropped cleanly inside 100x100 slots).
const PRIMARY_PATHS =
  'M174,133.5 120,166 120,346 174,378.5Z M186,126.2 242,92.5 270,92.5 298,109.3 270,155.5 256,147 186,189.2Z M186,385.8 242,419.5 270,419.5 298,402.7 270,356.5 256,365 186,322.8Z M220,228 264,274 404,188 404,242 268,326 252,326 192,262Z'
const SLATE_PATHS =
  'M308.5,115.5 368,151.3 342,194.5 281,161.8Z M308.5,396.5 368,360.7 342,317.5 281,350.2Z'

export function CheckRailLogo({ variant = 'icon', className, size = '100%' }: CheckRailLogoProps) {
  // Pure vector mark: AA cyan (#0079A1) on light surfaces, electric cyan (#00D6F6) on dark surfaces.
  const mark = (
    <g transform="translate(-14, -12) scale(0.244)">
      <path className="fill-[#0079A1] dark:fill-[#00D6F6]" d={PRIMARY_PATHS} />
      <path className="fill-[#64748B] dark:fill-[#7A8A9A]" d={SLATE_PATHS} />
    </g>
  )

  if (variant === 'icon') {
    return (
      <svg
        viewBox="112 84 300 344"
        className={className}
        style={{ width: size, height: size, display: 'inline-block', verticalAlign: 'middle' }}
        role="img"
        aria-label="CheckRail"
      >
        <path className="fill-[#0079A1] dark:fill-[#00D6F6]" d={PRIMARY_PATHS} />
        <path className="fill-[#64748B] dark:fill-[#7A8A9A]" d={SLATE_PATHS} />
      </svg>
    )
  }

  if (variant === 'horizontal') {
    return (
      <svg
        viewBox="0 0 440 100"
        className={className}
        style={{ width: size, height: 'auto', display: 'inline-block', verticalAlign: 'middle' }}
        role="img"
        aria-label="CheckRail"
      >
        {mark}
        <text
          x="110"
          y="64"
          fill="currentColor"
          fontSize="44"
          fontWeight="bold"
          fontFamily="var(--font-heading), 'Outfit', sans-serif"
          letterSpacing="3"
        >
          CHECK<tspan className="fill-[#0079A1] dark:fill-[#00E5FF]">RAIL</tspan>
        </text>
      </svg>
    )
  }

  return (
    <svg
      viewBox="0 0 260 215"
      className={className}
      style={{ width: size, height: 'auto', display: 'inline-block', verticalAlign: 'middle' }}
      role="img"
      aria-label="CheckRail"
    >
      <g transform="translate(70, 8) scale(1.2)">{mark}</g>
      <text
        x="130"
        y="162"
        textAnchor="middle"
        fill="currentColor"
        fontSize="32"
        fontWeight="bold"
        fontFamily="var(--font-heading), 'Outfit', sans-serif"
        letterSpacing="3"
      >
        CHECK<tspan className="fill-[#0079A1] dark:fill-[#00E5FF]">RAIL</tspan>
      </text>
      <text
        x="130"
        y="194"
        textAnchor="middle"
        className="fill-[#557482] dark:fill-[#C1D1DB]"
        fontSize="11"
        fontWeight="600"
        fontFamily="var(--font-sans), 'Inter', sans-serif"
        letterSpacing="4.5"
      >
        AI MANAGEMENT
      </text>
    </svg>
  )
}

