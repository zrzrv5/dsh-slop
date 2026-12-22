/** Simple original glyphs on a 20-unit grid. Decorative: every button carries its own label. */
import type { ReactElement, ReactNode } from 'react'

const icon = (children: ReactNode, filled = false) => function Icon({ size = 18 }: { readonly size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  )
}

export const PlayIcon = icon(<path d="M6.2 3.9c0-.8.9-1.3 1.6-.9l9 6.1c.6.4.6 1.4 0 1.8l-9 6.1c-.7.4-1.6-.1-1.6-.9z" />, true)
export const PauseIcon = icon(<><rect x="4.6" y="3.4" width="3.8" height="13.2" rx="1.2" /><rect x="11.6" y="3.4" width="3.8" height="13.2" rx="1.2" /></>, true)
export const PreviousIcon = icon(<><rect x="4" y="4.4" width="2.2" height="11.2" rx="1" /><path d="M15.9 5.3v9.4c0 .7-.8 1.1-1.4.7L7.8 10.700c-.5-.3-.5-1 0-1.400l6.700-4.700c.6-.4 1.400 0 1.400.7z" /></>, true)
export const NextIcon = icon(<><rect x="13.8" y="4.4" width="2.2" height="11.2" rx="1" /><path d="M4.100 5.300v9.400c0 .7.8 1.100 1.400.7l6.700-4.700c.5-.3.5-1 0-1.400L5.500 4.600c-.6-.4-1.400 0-1.400.7z" /></>, true)
export const LoopIcon = icon(<><path d="M4 9.500V8.500a3 3 0 0 1 3-3h8.500" /><path d="M13.300 3l2.500 2.500L13.300 8" /><path d="M16 10.500v1a3 3 0 0 1-3 3H4.500" /><path d="M6.700 17l-2.500-2.500L6.700 12" /></>)
export const ControlsIcon = icon(<><path d="M3 6.500h7M14.500 6.500H17M3 13.500h2.500M10 13.500h7" /><circle cx="12.200" cy="6.500" r="2.200" /><circle cx="7.700" cy="13.500" r="2.200" /></>)
export const FitIcon = icon(<><path d="M3.500 7V4.700c0-.7.5-1.200 1.200-1.200H7M13 3.500h2.300c.7 0 1.200.5 1.200 1.200V7M16.500 13v2.300c0 .7-.5 1.200-1.200 1.200H13M7 16.500H4.700c-.7 0-1.200-.5-1.200-1.200V13" /><circle cx="10" cy="10" r="2.400" /></>)
export const CopyImageIcon = icon(<><rect x="3" y="6" width="11" height="11" rx="2.200" /><path d="M6.500 3.500h7.800a2.500 2.500 0 0 1 2.500 2.500v7.500" /><path d="M3.500 14.500l3-3 2.300 2.300 1.700-1.600 3 2.800" /></>)
export const CloseIcon = icon(<path d="M5 5l10 10M15 5L5 15" />)
export const EyeIcon = icon(<><path d="M2.500 10S5.200 4.800 10 4.800 17.500 10 17.500 10 14.800 15.200 10 15.200 2.500 10 2.500 10z" /><circle cx="10" cy="10" r="2.300" /></>)
export const EyeOffIcon = icon(<><path d="M8.300 5a7 7 0 0 1 1.700-.2c4.800 0 7.500 5.200 7.500 5.200a13 13 0 0 1-2 2.600M12.800 14.500a6.800 6.800 0 0 1-2.800.7C5.200 15.200 2.500 10 2.500 10a13 13 0 0 1 3.300-3.700" /><path d="M3.500 3.500l13 13" /></>)
export const DragIcon = icon(<path d="M6.500 6.500L3 10l3.500 3.500M13.500 6.500L17 10l-3.500 3.500M3.500 10h13" />)
export const WarningIcon = icon(<><path d="M8.700 3.800L2.600 14.300c-.6 1 .1 2.200 1.300 2.200h12.200c1.200 0 1.900-1.200 1.300-2.200L11.300 3.800c-.6-1-2-1-2.600 0z" /><path d="M10 8v3.300M10 13.800v.1" /></>)
export const SidebarIcon = icon(<><rect x="2.800" y="4" width="14.400" height="12" rx="2.400" /><path d="M11.800 4v12" /></>)
export const AtomsIcon = icon(<><circle cx="6.500" cy="12.500" r="3.300" /><circle cx="13.800" cy="13.600" r="2.100" /><circle cx="12" cy="6" r="2.700" /></>)
export const ChevronIcon = icon(<path d="M6 8l4 4 4-4" />)
