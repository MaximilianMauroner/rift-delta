"use client"

import * as React from "react"

import { cn } from "@/shared/utils"
import { Button } from "./button"
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip"

function Table({
  className,
  containerClassName,
  containerRef,
  containerProps,
  ...props
}: React.ComponentProps<"table"> & {
  containerClassName?: string
  containerRef?: React.Ref<HTMLDivElement>
  containerProps?: Omit<React.ComponentProps<"div">, "children" | "className" | "ref">
}) {
  return (
    <div
      {...containerProps}
      data-slot="table-container"
      ref={containerRef}
      className={cn("relative w-full overflow-x-auto", containerClassName)}
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-xs", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("bg-ground [&_tr]:border-b-0", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableRow({ className, league, style, ...props }: React.ComponentProps<"tr"> & { league?: string }) {
  return (
    <tr
      data-slot="table-row"
      data-league={league}
      style={style}
      className={cn(
        // The one list row: a 1px rule between rows and a fill on hover. Rankings,
        // Matches and every table share it.
        "border-b border-line transition-colors duration-150 hover:bg-raised has-aria-expanded:bg-raised",
        className
      )}
      {...props}
    />
  )
}

const tableHeadClassName =
  "h-9 px-2 text-left align-middle text-xs font-normal whitespace-nowrap text-muted [&:has([role=checkbox])]:pr-0 [thead_&_button]:[font:inherit] [thead_&_button]:[letter-spacing:inherit] [thead_&_button]:[text-transform:inherit]"

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(tableHeadClassName, className)}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

/** A row's own label cell: a `<th scope="row">` that sits like a cell. */
function TableRowHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-row-head"
      scope="row"
      className={cn("p-2 text-left align-middle font-semibold whitespace-nowrap", className)}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-4 text-xs text-muted", className)}
      {...props}
    />
  )
}

/**
 * A sortable column head. The button carries the sort; `aria-sort` reports it.
 * `reportsSort={false}` keeps the button but leaves `aria-sort` to another head
 * that sorts by the same key, so one sorted column is announced. `tooltip`
 * explains the column on hover and focus.
 */
function SortHeader<K extends string>({
  label,
  columnKey,
  sortKey,
  descending,
  onSort,
  align,
  className,
  tooltip,
  reportsSort = true,
}: {
  label: React.ReactNode
  columnKey: K
  sortKey: string
  descending: boolean
  onSort: (key: K) => void
  align?: "right" | "center"
  className?: string
  tooltip?: React.ReactNode
  reportsSort?: boolean
}) {
  const active = sortKey === columnKey
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        "min-h-control w-full cursor-pointer justify-start gap-1 border-0 bg-transparent px-4 py-3 text-xs font-[number:600] text-[inherit] hover:bg-transparent hover:text-text focus-visible:rounded-none focus-visible:text-text focus-visible:outline-1 focus-visible:-outline-offset-3 focus-visible:outline-focus max-sm:px-1 max-sm:leading-[1.15] max-sm:whitespace-normal",
        align === "right" && "justify-end",
        align === "center" && "justify-center",
      )}
      onClick={() => onSort(columnKey)}
    >
      <span>{label}</span>
      {active ? <span aria-hidden="true">{descending ? "↓" : "↑"}</span> : null}
    </Button>
  )
  return (
    <th
      scope="col"
      data-slot="sort-header"
      className={cn(
        tableHeadClassName,
        "select-none p-0!",
        active && "text-text",
        align === "right" && "text-right",
        align === "center" && "text-center",
        className,
      )}
      aria-sort={reportsSort ? active ? (descending ? "descending" : "ascending") : "none" : undefined}
    >
      {tooltip ? (
        <Tooltip>
          <TooltipTrigger render={button} />
          <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
      ) : button}
    </th>
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
  TableRowHead,
  TableCaption,
  tableHeadClassName,
  SortHeader,
}
