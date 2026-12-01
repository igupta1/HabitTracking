import { notFound } from 'next/navigation'
import {
  dailyIn,
  checklistsIn,
  sectionsFor,
  nameOf,
  isUserId,
  USERS,
  type UserId,
} from '@/lib/habits'
import {
  loadDay,
  rollOverTasks,
  progress,
  isDone,
  recentWorkoutNames,
  weightHistory,
  habitHistory,
  type DayData,
  type WeightPoint,
  type DayMark,
} from '@/lib/queries'
import { toDay, formatDay, weekdayOf } from '@/lib/day'
import { HabitRow } from '@/components/rows'
import { WeeklyGroup } from '@/components/weekly'

export const dynamic = 'force-dynamic'

/** One person's day, section by section. */
function Column({
  who,
  day,
  weights,
  history,
  readOnly,
  names,
}: {
  who: UserId
  day: DayData
  weights: WeightPoint[]
  history: Record<string, DayMark[]>
  readOnly?: boolean
  names?: string[]
}) {
  const p = progress(who, day)

  return (
    <div>
      <div className="mb-3 flex items-center gap-3 px-4">
        <span
          className="grid h-8 w-8 place-items-center rounded-full text-sm font-medium text-black"
          style={{ backgroundColor: USERS[who].color }}
        >
          {nameOf(who)[0]}
        </span>
        <h2 className="flex-1 text-lg font-semibold">{nameOf(who)}</h2>
        <span className="tabular-nums text-lg font-semibold">
          {p.done}
          <span className="text-neutral-600">/{p.total}</span>
        </span>
      </div>

      <div className="space-y-4">
        {sectionsFor(who).map((section) => {
          // The day's rows, then — where the section has any — the week's
          // goals folded up beneath them, one row per checklist. The Sunday
          // Checklist only shows on Sunday (6), the day it is for.
          const sunday = weekdayOf(day.day) === 6
          const groups = checklistsIn(who, section).filter(
            (g) => g.name !== 'Sunday Checklist' || sunday
          )
          return (
            <section key={section}>
              <h3 className="px-4 pb-1.5 text-xs font-medium uppercase tracking-wide text-neutral-500">
                {section}
              </h3>
              <div className="card divide-y divide-neutral-800">
                {dailyIn(who, section).map((h) => (
                  <HabitRow
                    key={h.key}
                    user={who}
                    habit={h}
                    day={day}
                    done={isDone(who, h, day)}
                    readOnly={readOnly}
                    names={names}
                    weights={weights}
                    history={history}
                  />
                ))}
                {groups.map((g) => (
                  <WeeklyGroup
                    key={g.name}
                    name={g.name}
                    user={who}
                    habits={g.habits}
                    done={Object.fromEntries(g.habits.map((h) => [h.key, isDone(who, h, day)]))}
                    day={day}
                    readOnly={readOnly}
                  />
                ))}
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}

export default async function TodayPage({ params }: { params: Promise<{ user: string }> }) {
  const { user } = await params
  if (!isUserId(user)) notFound()

  const me = user
  const day = toDay()

  // Before the reads, so today's list already includes what was left over.
  // There is no cron in this app; opening the page is what advances the day.
  await rollOverTasks(me, day)

  const [mine, workoutNames, myWeights, myPast] = await Promise.all([
    loadDay(me, day),
    recentWorkoutNames(me),
    weightHistory(me, day),
    habitHistory(me, day),
  ])

  return (
    <main className="mx-auto max-w-2xl px-2 pb-16">
      <header className="px-4 pb-5 pt-6">
        <h1 className="text-3xl font-semibold tracking-tight">Today</h1>
        <p className="text-sm text-neutral-500">{formatDay(day)}</p>
      </header>

      <Column who={me} day={mine} weights={myWeights} history={myPast} names={workoutNames} />
    </main>
  )
}
