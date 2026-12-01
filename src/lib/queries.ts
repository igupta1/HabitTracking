import { sql } from '@/db'
import {
  habitsFor,
  isWeekly,
  ownsTask,
  weeklyKeys,
  type FoodRating,
  type Habit,
  type UserId,
} from './habits'
import { toDay, shiftDay, daysFrom, weekStart } from './day'

export type TaskRow = {
  id: string
  title: string
  done: boolean
  category: string | null
  subcategory: string | null
  priority: number | null
}

export type FoodRow = {
  id: string
  text: string
  calories: number | null
  protein_g: number | null
  rating: FoodRating | null
}
export type WorkoutRow = {
  id: string
  mode: 'strength' | 'cardio'
  name: string
  distance_miles: number | null
  duration_minutes: number | null
}

export type DayData = {
  day: string
  /** The Monday this day's checklist week starts on — the row every weekly check is on. */
  week: string
  toggles: Record<string, { done: boolean; count: number }>
  tasks: TaskRow[]
  food: FoodRow[]
  weight: number | null
  workouts: WorkoutRow[]
}

/**
 * `tasks.sort_order`, `tasks.subcategory`, `food.protein_g` and `food.rating`
 * all arrived
 * after the app was already deployed, and the only way to reach the hosted
 * database is a SQL console. Rather than make a schema edit a manual step, the
 * same idempotent statements from schema.sql run once per server process,
 * before the first read.
 */
let migrated: Promise<void> | undefined
function ensureColumns(): Promise<void> {
  migrated ??= (async () => {
    await sql`alter table tasks add column if not exists sort_order double precision`
    await sql`
      update tasks t set sort_order = s.n * 1000
      from (select id, row_number() over (partition by user_id, day
                                          order by done, priority nulls last, created_at) as n
            from tasks) s
      where t.id = s.id and t.sort_order is null`
    await sql`alter table tasks add column if not exists subcategory text`
    // These four spent one deploy as top-level categories before SWE gained
    // subcategories; move them down a level rather than orphaning them under
    // "Other". Matches nothing once it has run.
    await sql`
      update tasks set subcategory = category, category = 'SWE'
      where category in ('Production Operations', 'TPU Roadmap',
                         'Developer Quality of Life', 'Collaboration')`
    // SWE, Project and (later) Miscellaneous each split into In Progress /
    // Blocked. Everything already in them predates the split — including the
    // four subcategories above, long since dropped from the config — so it all
    // starts as In Progress rather than falling into "Other". Self-healing:
    // those two are the only subcategories the config now recognises, so this
    // settles after one pass.
    await sql`
      update tasks set subcategory = 'In Progress'
      where category in ('SWE', 'Project', 'Miscellaneous')
        and (subcategory is null or subcategory not in ('In Progress', 'Blocked'))`
    // 'Misc' spelled out. The name is a list's, a section's and a row's title
    // at once, and it is also what every task in the list stores as its
    // category — so renaming it in the config is a write, not a relabel.
    // Without this they would all fall to the catch-all list's "Other".
    await sql`update tasks set category = 'Miscellaneous' where category = 'Misc'`
    // No backfill: entries logged before protein tracking simply have none.
    await sql`alter table food add column if not exists protein_g int`
    // Likewise for the traffic light — everything logged before it is unrated.
    await sql`alter table food add column if not exists rating text`
    // Weekly goals spent one deploy anchored to the Sunday their week started
    // on, before weeks were moved to Monday–Sunday. Their checks are stored on
    // that anchor, so without this a goal ticked under the old reckoning would
    // read as unticked. +1 day, which is the anchor of the week now holding six
    // of the same seven days — so a check made this week stays checked this
    // week. Named key by key because a bare Sunday says nothing on its own:
    // every daily habit has Sundays too. Settles after one pass, those rows
    // landing on a Monday, and matches nothing written since.
    await sql`
      update toggles set day = day + 1
      where habit_key in ('w_visibility', 'w_debugging', 'w_run_distance',
                          'w_bike_distance', 'w_weight_down', 'w_dinner_parents',
                          'w_date_saloni', 'w_friends_adventure', 'w_album')
        and extract(dow from day) = 0`
    // Weekly goals likewise spent one deploy on Friday-to-Thursday weeks, so
    // whatever was checked from Fri Nov 20, 2026 sits on that Friday. That week
    // is now Mon Nov 16 – Sun Nov 22: move those checks onto its Monday, the
    // newer of the two winning where both exist, then drop the Friday rows.
    // Only the weekly keys — a daily habit checked that Friday stays put. A
    // weekly row never lands on a Friday again, so this settles after one pass.
    const weekly = weeklyKeys('ishaan')
    await sql`
      insert into toggles (user_id, habit_key, day, done, count, updated_at)
      select user_id, habit_key, '2026-11-16', done, count, updated_at from toggles
      where day = '2026-11-20' and habit_key = any(${weekly}::text[])
      on conflict (user_id, habit_key, day) do update
        set done = excluded.done, count = excluded.count, updated_at = excluded.updated_at
        where toggles.updated_at < excluded.updated_at`
    await sql`
      delete from toggles
      where day = '2026-11-20' and habit_key = any(${weekly}::text[])`
  })().catch((e) => {
    migrated = undefined // a cold-start timeout shouldn't poison every later load
    throw e
  })
  return migrated
}

/**
 * Unfinished tasks follow you forward: anything still open from an earlier day
 * is moved onto `day` the first time someone loads the page. Moving the row
 * rather than copying it keeps one task with one id — you can't finish
 * yesterday's copy and still be staring at today's.
 *
 * Only ever called for today. Carried tasks keep their order relative to each
 * other and land as a block above whatever today already holds, so a task left
 * open for a week keeps arriving at the top until it's done or ✕'d.
 */
export async function rollOverTasks(user: UserId, day: string = toDay()): Promise<void> {
  await ensureColumns()
  await sql`
    with carried as (
      select id, row_number() over (order by sort_order nulls last, created_at) as n
      from tasks where user_id = ${user} and day < ${day} and not done
    ),
    today as (
      select coalesce(min(sort_order), 0) as floor, (select count(*) from carried) as n
      from tasks where user_id = ${user} and day = ${day}
    )
    update tasks t
    set day = ${day},
        -- n + 1 so the last carried row still lands below today's first, not on it
        sort_order = (select floor - (n + 1) * 1000 from today) + c.n * 1000
    from carried c
    where t.id = c.id`
}

export async function loadDay(user: UserId, day: string = toDay()): Promise<DayData> {
  await ensureColumns() // a no-op after the first call; see above
  const week = weekStart(day)
  const weekly = weeklyKeys(user)
  const [toggles, weeklyRows, tasks, food, weights, workouts] = await Promise.all([
    sql<{ habit_key: string; done: boolean; count: number }[]>`
      select habit_key, done, count from toggles
      where user_id = ${user} and day = ${day}`,
    // The week's goals, whose one row per week sits on the Monday it starts —
    // so it reads the same from any day of that week. Asked for by key rather
    // than by day alone, or this would also pick up whatever daily habits were
    // checked that Monday. A user with no weekly goals skips it, since
    // `any('{}')` would be a round trip to learn that.
    weekly.length
      ? sql<{ habit_key: string; done: boolean; count: number }[]>`
          select habit_key, done, count from toggles
          where user_id = ${user} and day = ${week}
            and habit_key = any(${weekly}::text[])`
      : [],
    // Hand-picked order within a segment; the client groups by category and
    // then priority (see groupTasks), which is the only sort that happens on
    // its own. Ticking a task off leaves it exactly where you put it.
    sql<TaskRow[]>`
      select id, title, done, category, subcategory, priority from tasks
      where user_id = ${user} and day = ${day}
      order by sort_order nulls last, created_at`,
    sql<FoodRow[]>`
      select id, text, calories, protein_g, rating from food
      where user_id = ${user} and day = ${day} order by created_at`,
    sql<{ lbs: number }[]>`
      select lbs from weights where user_id = ${user} and day = ${day}`,
    sql<WorkoutRow[]>`
      select id, mode, name, distance_miles, duration_minutes
      from workouts where user_id = ${user} and day = ${day} order by created_at`,
  ])

  return {
    day,
    week,
    // One map for both cadences: no two habits share a key, so where a row was
    // stored never matters to whoever reads it back out.
    toggles: Object.fromEntries(
      [...toggles, ...weeklyRows].map((t) => [t.habit_key, { done: t.done, count: t.count }])
    ),
    tasks,
    food,
    weight: weights[0]?.lbs ?? null,
    workouts,
  }
}

/** Whether today's data alone implies the habit is done. */
function impliedByData(user: UserId, h: Habit, d: DayData): boolean {
  switch (h.kind) {
    case 'strength':
      return d.workouts.some((w) => w.mode === 'strength')
    case 'cardio':
      return d.workouts.some((w) => w.mode === 'cardio')
    case 'food':
      return d.food.length > 0
    case 'weight':
      return d.weight !== null
    case 'tasks': {
      // Nothing to read off a list whose tasks carry no check: finishing one
      // deletes it, so "done" is never written down anywhere. The row's own
      // check stays, as a plain manual toggle.
      if (h.checks === false) return false
      // Each list is judged on its own rows, so clearing SWE says nothing about
      // Project — they are separate habits with separate checks.
      const mine = d.tasks.filter((t) => ownsTask(user, h, t))
      if (mine.length === 0) return false
      // Clearing the must-dos counts as done, even with P2/P3 left over. With no
      // P1s to clear it falls back to needing the whole list.
      const p1 = mine.filter((t) => t.priority === 1)
      return p1.length > 0 ? p1.every((t) => t.done) : mine.every((t) => t.done)
    }
    default:
      return false
  }
}

/**
 * Whether a single habit counts as done for the day.
 *
 * For toggles and counters the stored row *is* the state. For the data-backed
 * kinds it's a manual override: the mere existence of a row means it was
 * checked or unchecked by hand, and that beats what the data implies. Adding
 * data deletes the row, so the automatic behaviour resumes.
 */
export function isDone(user: UserId, h: Habit, d: DayData): boolean {
  const row = d.toggles[h.key]
  switch (h.kind) {
    case 'toggle':
      return row?.done ?? false
    case 'counter':
      return (row?.count ?? 0) >= (h.target ?? 1)
    default:
      return row ? row.done : impliedByData(user, h, d)
  }
}

/**
 * The day's score, in the header beside each name. Weekly goals are left out:
 * a week's work is not today's, and counting them would open every Monday nine
 * short with no way to catch up by bedtime.
 */
export function progress(user: UserId, d: DayData): { done: number; total: number } {
  const hs = habitsFor(user).filter((h) => !isWeekly(h))
  return { done: hs.filter((h) => isDone(user, h, d)).length, total: hs.length }
}


export type WeightPoint = { day: string; lbs: number }

/** How far back the chart behind the weight row reaches. */
export const WEIGHT_WINDOW_DAYS = 90

/**
 * Body weight over the last WEIGHT_WINDOW_DAYS, oldest first — the whole of
 * what the weight chart draws. The only read in the app that looks past today,
 * so it's the only place `day` comes back out of the database: as text, to stay
 * the same `YYYY-MM-DD` string everything else passes around.
 */
export async function weightHistory(
  user: UserId,
  day: string = toDay()
): Promise<WeightPoint[]> {
  return sql<WeightPoint[]>`
    select to_char(day, 'YYYY-MM-DD') as day, lbs from weights
    where user_id = ${user} and day > ${day}::date - ${WEIGHT_WINDOW_DAYS}::int
    order by day`
}

/** `note` is what was logged that day, where the day has more to say than yes. */
export type DayMark = { day: string; done: boolean; note?: string }

/** How far back the consistency grid reaches. */
export const HISTORY_WINDOW_DAYS = 90

/**
 * Done or not, day by day, for every habit whose config asks for a history —
 * what the grid behind those rows draws.
 *
 * The rule is `isDone`'s, applied to a window instead of one day: a stored
 * toggle row is the answer where there is one, and for the workout-backed kinds
 * the existence of a workout answers where there isn't. It is written out again
 * here rather than reused because isDone reads a whole day's DayData and this
 * would have to build ninety of them.
 *
 * The window starts at the earliest day anything was recorded, not a flat 90
 * days back, so a fortnight-old install reads as a fortnight of habit rather
 * than ten weeks of failure it was never around for.
 */
export async function habitHistory(
  user: UserId,
  day: string = toDay()
): Promise<Record<string, DayMark[]>> {
  const tracked = habitsFor(user).filter((h) => h.history)
  if (tracked.length === 0) return {}

  const from = shiftDay(day, -(HISTORY_WINDOW_DAYS - 1))
  const [toggles, workouts] = await Promise.all([
    sql<{ habit_key: string; day: string; done: boolean; count: number }[]>`
      select habit_key, to_char(day, 'YYYY-MM-DD') as day, done, count from toggles
      where user_id = ${user} and day between ${from}::date and ${day}::date`,
    sql<{ day: string; mode: string; name: string }[]>`
      select distinct to_char(day, 'YYYY-MM-DD') as day, mode, name from workouts
      where user_id = ${user} and day between ${from}::date and ${day}::date`,
  ])

  const marks = new Map(toggles.map((t) => [`${t.habit_key}|${t.day}`, t]))
  const worked = new Set(workouts.map((w) => `${w.mode}|${w.day}`))
  // What was typed that day, so hovering a strength cell says "Push" rather
  // than just that something happened. Joined because cardio allows several.
  const logged = new Map<string, string>()
  for (const w of workouts) {
    if (!w.name) continue
    const k = `${w.mode}|${w.day}`
    const had = logged.get(k)
    logged.set(k, had ? `${had} · ${w.name}` : w.name)
  }

  // Nothing recorded in the window means nothing to draw — no grid of blanks.
  const seen = [...toggles, ...workouts].map((r) => r.day).sort()
  if (seen.length === 0) return {}
  const days = daysFrom(seen[0], day)

  return Object.fromEntries(
    tracked.map((h) => [
      h.key,
      days.map((d) => {
        const row = marks.get(`${h.key}|${d}`)
        const done =
          h.kind === 'counter'
            ? (row?.count ?? 0) >= (h.target ?? 1)
            : h.kind === 'toggle'
              ? (row?.done ?? false)
              : // strength and cardio, whose kind is also the workout's mode
                (row?.done ?? worked.has(`${h.kind}|${d}`))
        // Only strength: its name is the session ("Push"), which is the thing
        // worth reading back. Cardio's would just say "run" beside a run.
        const note = h.kind === 'strength' ? logged.get(`strength|${d}`) : undefined
        return { day: d, done, note }
      }),
    ])
  )
}

/**
 * Strength workout names this user has typed before ("Push", "Pull", "Legs"),
 * most recent first — feeds the datalist so it's one tap after the first week.
 */
export async function recentWorkoutNames(user: UserId): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    select name from workouts
    where user_id = ${user} and mode = 'strength' and name <> ''
    group by name order by max(created_at) desc limit 12`
  return rows.map((r) => r.name)
}
