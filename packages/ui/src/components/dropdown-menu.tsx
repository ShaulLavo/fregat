'use client'

import { playClickFeedback } from '@workspace/ui/patterns/feedback-layer'

import { Menu as MenuPrimitive } from '@base-ui/react/menu'

import { cn } from '@workspace/ui/lib/utils'
import {
  SHEET_BACKDROP_CLASS,
  SHEET_FRAME_CLASS,
  SHEET_POSITIONER_CLASS,
  SHEET_SURFACE_CLASS,
  usePresentation,
} from '@workspace/ui/patterns/sheet'
import { CheckIcon } from '@phosphor-icons/react'

function DropdownMenu(props: MenuPrimitive.Root.Props) {
  return <MenuPrimitive.Root data-slot='dropdown-menu' {...props} />
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
  return <MenuPrimitive.Portal data-slot='dropdown-menu-portal' {...props} />
}

function DropdownMenuTrigger(props: MenuPrimitive.Trigger.Props) {
  const presentation = usePresentation()
  return (
    <MenuPrimitive.Trigger
      data-slot='dropdown-menu-trigger'
      data-press-depth
      data-feedback={presentation === 'sheet' ? 'open' : 'tap'}
      {...props}
      onClickCapture={(event) => {
        props.onClickCapture?.(event)
        playClickFeedback(event.nativeEvent, event.currentTarget)
      }}
    />
  )
}

function DropdownMenuContent({
  align = 'start',
  alignOffset = 0,
  anchor,
  side = 'bottom',
  sideOffset = 4,
  className,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'anchor' | 'side' | 'sideOffset'
  >) {
  const presentation = usePresentation()
  const sheet = presentation === 'sheet'
  return (
    <MenuPrimitive.Portal>
      {sheet ? (
        <MenuPrimitive.Backdrop data-slot='sheet-backdrop' className={SHEET_BACKDROP_CLASS} />
      ) : null}
      <MenuPrimitive.Positioner
        className={sheet ? SHEET_POSITIONER_CLASS : 'isolate z-50 outline-none'}
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        side={side}
        sideOffset={sideOffset}
      >
        <MenuPrimitive.Popup
          data-slot='dropdown-menu-content'
          data-presentation={presentation}
          className={
            sheet
              ? cn(SHEET_SURFACE_CLASS, className, SHEET_FRAME_CLASS)
              : cn(
                  'z-50 overscroll-contain max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg text-popover-foreground shadow-md ring-1 ring-foreground/10 bg-popover-solid ease-out-strong data-open:animation-duration-(--duration-enter) data-closed:animation-duration-(--duration-exit) outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95',
                  className,
                )
          }
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot='dropdown-menu-group' {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot='dropdown-menu-label'
      data-inset={inset === true ? true : undefined}
      className={cn(
        'px-2 py-(--density-menu-item-padding-y) text-xs text-muted-foreground data-inset:pl-(--menu-inset-padding)',
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <MenuPrimitive.Item
      data-slot='dropdown-menu-item'
      data-feedback='tap'
      data-inset={inset === true ? true : undefined}
      data-variant={variant}
      className={cn(
        "group/dropdown-menu-item pointer-coarse:min-h-10 data-[selected=true]:bg-row-selected data-[selected=true]:text-foreground relative flex cursor-default items-center gap-2 rounded-md px-2 py-(--density-menu-item-padding-y) text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-(--menu-inset-padding) data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-(--icon-size) data-[variant=destructive]:*:[svg]:text-destructive",
        className,
      )}
      {...props}
      onClickCapture={(event) => {
        props.onClickCapture?.(event)
        playClickFeedback(event.nativeEvent, event.currentTarget)
      }}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot='dropdown-menu-checkbox-item'
      data-feedback='tick'
      data-inset={inset === true ? true : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-md py-(--density-menu-item-padding-y) pr-8 pl-2 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-(--menu-inset-padding) data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-(--icon-size)",
        className,
      )}
      checked={checked}
      {...props}
      onClickCapture={(event) => {
        props.onClickCapture?.(event)
        playClickFeedback(event.nativeEvent, event.currentTarget)
      }}
    >
      <span
        className='pointer-events-none absolute right-2 flex items-center justify-center'
        data-slot='dropdown-menu-checkbox-item-indicator'
      >
        <MenuPrimitive.CheckboxItemIndicator data-slot='check-indicator'>
          <CheckIcon />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

/** A boolean as a switch row: toggling keeps the menu open, like a settings row. */
function DropdownMenuSwitchItem({
  className,
  children,
  ...props
}: MenuPrimitive.CheckboxItem.Props) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot='dropdown-menu-switch-item'
      data-feedback='tick'
      className={cn(
        'group/switch-item relative flex cursor-default items-center gap-2 rounded-md px-2 py-(--density-menu-item-padding-y) text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50',
        className,
      )}
      {...props}
      onClickCapture={(event) => {
        props.onClickCapture?.(event)
        playClickFeedback(event.nativeEvent, event.currentTarget)
      }}
    >
      {children}
      <span
        aria-hidden
        data-slot='dropdown-menu-switch-item-indicator'
        className='group-data-unchecked/switch-item:bg-input dark:group-data-unchecked/switch-item:bg-input/80 group-data-checked/switch-item:bg-primary ml-auto inline-flex h-[14px] w-[24px] shrink-0 items-center rounded-full p-px transition-colors'
      >
        <span className='bg-card-solid dark:group-data-unchecked/switch-item:bg-foreground dark:group-data-checked/switch-item:bg-primary-foreground block size-3 rounded-full transition-transform group-data-checked/switch-item:translate-x-[calc(100%-2px)]' />
      </span>
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup data-slot='dropdown-menu-radio-group' {...props} />
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot='dropdown-menu-radio-item'
      data-feedback='tick'
      data-inset={inset === true ? true : undefined}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-md py-(--density-menu-item-padding-y) pr-8 pl-2 text-xs outline-hidden select-none focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-(--menu-inset-padding) data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-(--icon-size)",
        className,
      )}
      {...props}
      onClickCapture={(event) => {
        props.onClickCapture?.(event)
        playClickFeedback(event.nativeEvent, event.currentTarget)
      }}
    >
      <span
        className='pointer-events-none absolute right-2 flex items-center justify-center'
        data-slot='dropdown-menu-radio-item-indicator'
      >
        <MenuPrimitive.RadioItemIndicator data-slot='check-indicator'>
          <CheckIcon />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  )
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot='dropdown-menu-separator'
      className={cn('-mx-1 h-px', className)}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSwitchItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
}
