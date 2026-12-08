"use client"

import * as React from "react"

import { leagueColor } from '../../shared/teamColor'
import { cn } from "@/shared/utils"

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
      style={league ? { ...style, borderLeft: `3px solid ${leagueColor(league)}` } : style}
      className={cn(
        "border-b-[3px] border-ground transition-colors duration-150 hover:bg-raised has-aria-expanded:bg-raised",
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

export {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
  tableHeadClassName,
}
