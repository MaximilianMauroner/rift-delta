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
        ghost: "disabled:border-transparent text-muted hover:bg-raised hover:text-text aria-expanded:bg-raised aria-expanded:text-text aria-pressed:bg-[var(--active)] aria-pressed:text-text",
        // The one selected treatment, shared by nav, scope rows and filter strips.
        tab: "rounded-md border-transparent disabled:border-transparent font-semibold text-muted hover:bg-raised hover:text-text aria-pressed:bg-[var(--active)] aria-pressed:text-text aria-[current=page]:bg-[var(--active)] aria-[current=page]:text-text",
        link: "disabled:border-transparent text-text underline underline-offset-2",
      },
      size: {
        default:
          "h-control gap-1.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // Heights come from the control tokens in base.css: the standard
        // control (default, lg, tab, icon, icon-lg) or the compact one in dense
        // rows and toolbars (sm, xs, icon-sm, icon-xs). xs and icon-xs only
        // tighten the padding, text and icon.
        xs: "h-control-sm gap-1 rounded-sm px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-control-sm gap-1 rounded-sm px-3 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-control gap-1.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // The tab look at the standard size, for filter and scope bars.
        tab: "h-control gap-1.5 px-3 text-sm",
        icon: "size-control",
        "icon-xs": "size-control-sm rounded-sm [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-control-sm rounded-sm",
        "icon-lg": "size-control",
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
