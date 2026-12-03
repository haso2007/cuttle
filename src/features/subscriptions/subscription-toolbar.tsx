import { IconClock, IconPlus, IconRefresh } from "@tabler/icons-react"
import { cn } from "tailwind-variants"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { SUBSCRIPTION_STATE_LABELS } from "./labels"
import type { SubscriptionState } from "./labels"
import type { CheckProgress } from "./queries"

export type StatusFilter = SubscriptionState | "all"

export const DEFAULT_CHECK_INTERVAL_MINUTES = 60

export const CHECK_INTERVAL_OPTIONS = [
  { label: "自动测活：关闭", value: "0" },
  { label: "每 15 分钟", value: "15" },
  { label: "每 30 分钟", value: "30" },
  { label: "每 60 分钟", value: "60" },
  { label: "每 2 小时", value: "120" },
  { label: "每 6 小时", value: "360" },
] as const

const STATUS_OPTIONS: Array<{ label: string; value: StatusFilter }> = [
  { label: "全部状态", value: "all" },
  ...SUBSCRIPTION_STATE_LABELS,
]

/** The status filter, auto-check interval, live check trigger, and "新建" button. */
export function SubscriptionToolbar({
  canCheck,
  checkIntervalMinutes,
  checking,
  onCheck,
  onCheckIntervalChange,
  onCreate,
  onStatusChange,
  progress,
  status,
}: {
  canCheck: boolean
  checkIntervalMinutes: number
  checking: boolean
  onCheck: () => void
  onCheckIntervalChange: (minutes: number) => void
  onCreate: () => void
  onStatusChange: (next: StatusFilter) => void
  progress: CheckProgress | null
  status: StatusFilter
}) {
  const progressText =
    progress && progress.total > 0 ? `检测中 ${progress.done}/${progress.total}` : "检测中…"
  return (
    <div className="flex items-center gap-2.5 md:gap-3">
      <Select
        items={STATUS_OPTIONS}
        value={status}
        onValueChange={(value) => onStatusChange((value as StatusFilter) ?? "all")}
      >
        <SelectTrigger
          aria-label="按状态过滤"
          className={cn(
            "border-border px-2.5 text-[12.5px] max-md:h-11!",
            "hidden lg:flex lg:w-[7.5rem]",
          )}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {STATUS_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <Select
        items={CHECK_INTERVAL_OPTIONS}
        value={String(checkIntervalMinutes)}
        onValueChange={(value) => {
          const parsed = Number(value)
          if (Number.isFinite(parsed) && parsed >= 0) onCheckIntervalChange(parsed)
        }}
      >
        <SelectTrigger
          aria-label="定时测活间隔"
          className={cn(
            "border-border px-2.5 text-[12.5px] max-md:h-11!",
            "hidden md:flex md:w-[8.75rem]",
          )}
        >
          <IconClock className="size-3.5 shrink-0 text-muted-foreground" />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {CHECK_INTERVAL_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <Button variant="outline" disabled={!canCheck || checking} onClick={onCheck}>
        <IconRefresh data-icon="inline-start" className={checking ? "animate-spin" : undefined} />
        <span className="md:hidden">
          {checking ? (progress ? `${progress.done}/${progress.total}` : "检测中") : "检测"}
        </span>
        <span className="max-md:hidden">{checking ? progressText : "立即检测"}</span>
      </Button>
      {/* Same height as the status select beside it. */}
      <Button onClick={onCreate}>
        <IconPlus data-icon="inline-start" />
        <span className="md:hidden">新建</span>
        <span className="max-md:hidden">新建订阅</span>
      </Button>
    </div>
  )
}
