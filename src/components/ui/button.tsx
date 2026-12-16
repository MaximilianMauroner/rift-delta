import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/shared/utils"

const baseVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm whitespace-nowrap transition-[background-color,border-color,color] duration-150 select-none disabled:pointer-events-none disabled:cursor-not-allowed disabled:border-line disabled:bg-transparent disabled:text-muted disabled:opacity-60 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    // Four looks, one meaning each. Primary: the one filled action a screen
    // commits with (at most one per screen). Secondary (`outline`): every other
    // action, Retry and Refresh included. Ghost: low-emphasis actions inside a
    // row or toolbar. Disabled: the same muted, unfilled look for every variant,
    // so a disabled primary never reads as the main action (ghost-like
    // variants keep no border).
    variants: {
      variant: {
        default: "bg-text font-bold text-ground hover:bg-text/85",
        outline: "border-muted bg-transparent text-text hover:bg-raised aria-expanded:bg-raised",
        ghost: "disabled:border-transparent text-muted hover:bg-raised hover:text-text aria-expanded:bg-raised aria-expanded:text-text",
        // The one selected treatment, shared by nav, scope rows and filter strips.
        tab: "rounded-md border-transparent disabled:border-transparent font-semibold text-muted hover:bg-raised hover:text-text aria-pressed:bg-[var(--active)] aria-pressed:text-text aria-[current=page]:bg-[var(--active)] aria-[current=page]:text-text",
        link: "disabled:border-transparent text-text underline underline-offset-2",
      },
      size: {
        default:
          "h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-md px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 px-3 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // The shared height for every control that sits in a filter or scope
        // bar, so tabs, selects and inputs line up on one baseline.
        tab: "h-[var(--control-h)] gap-1.5 px-3 text-sm",
        icon: "size-8",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

/** The variant classes, merged so a variant's border or colour replaces the base one. */
function buttonVariants(props?: Parameters<typeof baseVariants>[0]) {
  return cn(baseVariants(props))
}

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof baseVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(baseVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
