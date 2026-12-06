// Define the GetTaskById tool
import {Tool} from "./tool.types";
import {textify} from "./telegramFormat";
import {recordEvent} from './eventLog';

/** Throw if a date-time tool arg doesn't parse. Without this, `new Date(garbage)`
 * silently yields Invalid Date and the task never fires again — invisible in
 * silent background runs (collision fixer) where nobody reads the reply. */
function assertParseableDate(value: string, field: string): void {
    if (isNaN(new Date(value).getTime())) {
        throw new Error(`Invalid ${field}: "${value}" is not a parseable ISO date-time`);
    }
}

const DAY_MS = 24 * 60 * 60_000;

/** Earliest next ping after a reminder, for a task with no deadline and no routine.
 * Nothing is lost if such a task waits, and hourly pings on one read as spam. The
 * prompt alone did not hold: the model saw the user's weekly rule and still chose
 * the default spacing, so the limit lives in code. */
const NO_DEADLINE_PING_FLOOR_MS: Partial<Record<Task['annoyance'], number>> = {
    low: 7 * DAY_MS,
    med: DAY_MS,
};

/** Backoff when a reminder turn left a task unscheduled and no floor applies, so it
 * re-pings instead of vanishing until the user next chats. */
const REPING_MS: Record<string, number> = {
    low: 150 * 60_000, // ~2.5h
    med: 45 * 60_000,
    high: 4 * 60_000,
};

export function nextPingFloor(task: Pick<Task, 'dueAt' | 'routineId' | 'annoyance'>, now: Date): Date | null {
    if (task.dueAt || task.routineId) return null;
    const floor = NO_DEADLINE_PING_FLOOR_MS[task.annoyance];
    // Whole minutes, because that is how the limit is shown and how the model picks.
    return floor ? new Date(Math.floor((now.getTime() + floor) / 60_000) * 60_000) : null;
}

export type ReminderOutcome = 'delivered' | 'undelivered' | 'held';

/** Only reminder turns settle tasks. Chat tools keep the ping the user requested.
 * originalPingAt is captured before the turn, before the model can reschedule it. */
export async function settleRemindedTask(userId: number, taskId: string, now: Date = new Date(), outcome: ReminderOutcome = 'delivered', originalPingAt?: Date): Promise<void> {
    let found = false;
    let capped = false;
    if (outcome === 'delivered') noteRoutineTaskDelivered(userId, taskId, now);
    await updateUserTask(userId, taskId, t => {
        if (outcome !== 'delivered' && t.status !== 'needs_replanning') return;
        found = true;
        if (outcome === 'held') {
            t.status = 'pending';
            t.pingAt = originalPingAt ?? t.pingAt;
            return;
        }
        const baseGap = REPING_MS[t.annoyance] ?? REPING_MS.med;
        if (outcome === 'undelivered') {
            t.undeliveredCount = (t.undeliveredCount ?? 0) + 1;
            if (t.undeliveredCount >= 3) {
                t.status = 'cancelled';
                t.closedReason = 'undelivered_cap';
                capped = true;
            } else {
                t.status = 'pending';
                t.pingAt = new Date(now.getTime() + baseGap * 2 ** (t.undeliveredCount - 1));
            }
            return;
        }
        t.undeliveredCount = 0;
        t.unansweredPings = (t.unansweredPings ?? 0) + 1;
        if (t.status !== 'pending' && t.status !== 'needs_replanning') return;
        if (!t.requiresAction) {
            t.status = 'completed';
            return;
        }
        let floor = nextPingFloor(t, now);
        if (!t.dueAt) {
            const gap = Math.min(7 * DAY_MS, baseGap * 2 ** t.unansweredPings);
            floor = new Date(Math.max(floor?.getTime() ?? 0, now.getTime() + gap));
        }
        if (t.status === 'needs_replanning') {
            t.status = 'pending';
            t.pingAt = floor ?? new Date(now.getTime() + baseGap);
        } else if (floor && t.pingAt < floor) {
            t.pingAt = floor;
        }
    });
    if (found) recordEvent(`reminder_${outcome}`, outcome === 'undelivered' ? 'warn' : 'info', {userId, ref: taskId});
    if (capped) recordEvent('reminder_cap', 'warn', {userId, ref: taskId, data: {reason: 'undelivered_cap'}});
}
import {
    addUserTask,
    generateShortId,
    getAllTasks,
    getRoutine,
    getTask,
    Task,
    TaskStatus,
    updateUserRoutine,
    updateUserTask,
    removeUserTask,
    noteRoutineTaskDelivered
} from "./userStore";

export const GetTaskById: Tool = {
    name: 'GetTaskById',
    description: 'Get a single task by its ID',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to retrieve'
            }
        },
        required: ['task_id']
    },
    execute: async (args: { userId: string; task_id: string }) => {
        const userId = parseInt(args.userId);
        const taskId = args.task_id;

        const task = await getTask(userId, taskId);
        if (!task) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        return {
            task: task
        };
    }
};

export const GetTasksByIdList: Tool = {
    name: 'GetTasksByIdList',
    description: 'Get multiple tasks by their IDs',
    parameters: {
        type: 'object',
        properties: {
            task_ids: {
                type: 'array',
                items: {
                    type: 'string'
                },
                description: 'Array of task IDs to retrieve'
            }
        },
        required: ['task_ids']
    },
    execute: async (args: { userId: string; task_ids: string[] }) => {
        const userId = parseInt(args.userId);
        const taskIds = args.task_ids;

        const allTasks = await getAllTasks(userId);
        const requestedTasks = allTasks.filter(task => taskIds.includes(task.id));

        const foundIds = requestedTasks.map(task => task.id);
        const missingIds = taskIds.filter(id => !foundIds.includes(id));

        return {
            tasks: requestedTasks,
            count: requestedTasks.length,
            found_ids: foundIds,
            missing_ids: missingIds
        };
    }
};

export const AddTask: Tool = {
    name: 'AddTask',
    description: 'Create a new task',
    parameters: {
        type: 'object',
        properties: {
            name: {
                type: 'string',
                description: 'The name/title of the task'
            },
            routine_id: {
                type: 'string',
                description: 'The ID of the routine this task belongs to (optional)'
            },
            due_at: {
                type: 'string',
                description: 'The due date for the task in ISO format (optional)',
                format: 'date-time'
            },
            ping_at: {
                type: 'string',
                description: 'When to ping/remind about this task in ISO format',
                format: 'date-time'
            },
            annoyance: {
                type: 'string',
                description: 'The annoyance level for the task',
                enum: ['low', 'med', 'high']
            },
            requires_action: {
                type: 'boolean',
                description: 'Whether the task requires action from user'
            }
        },
        required: ['name', 'ping_at']
    },
    execute: async (args: {
        userId: string;
        name: string;
        routine_id?: string;
        due_at?: string;
        ping_at: string;
        annoyance?: string;
        requires_action?: boolean;
    }) => {
        const userId = parseInt(args.userId);

        // Validate annoyance level if provided
        if (args.annoyance && !['low', 'med', 'high'].includes(args.annoyance)) {
            throw new Error(`Invalid annoyance level: ${args.annoyance}. Must be one of: low, med, high`);
        }
        assertParseableDate(args.ping_at, 'ping_at');
        if (args.due_at) assertParseableDate(args.due_at, 'due_at');
        const cleanName = textify(args.name);

        const newTask: Task = {
            id: generateShortId(),
            name: cleanName,
            routineId: args.routine_id,
            dueAt: args.due_at ? new Date(args.due_at) : undefined,
            pingAt: new Date(args.ping_at),
            requiresAction: args.requires_action ?? false,
            status: 'pending',
            annoyance: (args.annoyance as 'low' | 'med' | 'high') || 'low',
            postponeCount: 0,
            createdAt: new Date()
        };

        await addUserTask(userId, newTask);

        return {
            success: true,
            task: newTask,
            message: `Task "${newTask.name}" created successfully`
        };
    }
};

export const GetTasksByStatus: Tool = {
    name: 'GetTasksByStatus',
    description: 'Fetch all tasks filtered by status (defaults to pending if not specified)',
    parameters: {
        type: 'object',
        properties: {
            status: {
                type: 'string',
                description: 'The status to filter tasks by (e.g., "pending", "completed", "failed", "needs_replanning", "cancelled"). Defaults to "pending" if not specified.',
                enum: ['pending', 'completed', 'failed', 'needs_replanning', 'cancelled']
            }
        },
        required: []
    },
    execute: async (args: { userId: string; status?: string }) => {
        const userId = parseInt(args.userId);
        const status = (args.status as TaskStatus) || 'pending';

        // Validate status
        if (!['pending', 'completed', 'failed', 'needs_replanning', 'cancelled'].includes(status)) {
            throw new Error(`Invalid status: ${status}. Must be one of: pending, completed, failed, needs_replanning, cancelled`);
        }

        const allTasks = await getAllTasks(userId);
        const filteredTasks = allTasks.filter(task => task.status === status);

        return {
            tasks: filteredTasks,
            count: filteredTasks.length,
            status: status
        };
    }
};

export const UpdateTask: Tool = {
    name: 'UpdateTask',
    description: 'Update a single existing task with new information',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to update'
            },
            name: {
                type: 'string',
                description: 'The new name for the task'
            },
            status: {
                type: 'string',
                description: 'The new status for the task',
                enum: ['pending', 'completed', 'failed', 'needs_replanning', 'cancelled']
            },
            annoyance: {
                type: 'string',
                description: 'The new annoyance level for the task',
                enum: ['low', 'med', 'high']
            },
            due_at: {
                type: 'string',
                description: 'The new deadline date for the task in ISO format',
                format: 'date-time'
            },
            ping_at: {
                type: 'string',
                description: 'The next time system will trigger task / ping user',
                format: 'date-time'
            },
            requires_action: {
                type: 'boolean',
                description: 'Whether the task requires action'
            }
        },
        required: ['task_id']
    },
    execute: async (args: {
        userId: string;
        task_id: string;
        name?: string;
        status?: string;
        annoyance?: string;
        due_at?: string;
        ping_at?: string;
        requires_action?: boolean;
    }) => {
        const userId = parseInt(args.userId);
        const taskId = args.task_id;

        // Validate status if provided
        if (args.status && !['pending', 'completed', 'failed', 'needs_replanning', 'cancelled'].includes(args.status)) {
            throw new Error(`Invalid status: ${args.status}. Must be one of: pending, completed, failed, needs_replanning, cancelled`);
        }

        // Validate annoyance level if provided
        if (args.annoyance && !['low', 'med', 'high'].includes(args.annoyance)) {
            throw new Error(`Invalid annoyance level: ${args.annoyance}. Must be one of: low, med, high`);
        }

        if (args.ping_at) assertParseableDate(args.ping_at, 'ping_at');
        if (args.due_at) assertParseableDate(args.due_at, 'due_at');

        // Check if task exists
        const existingTask = await getTask(userId, taskId);
        if (!existingTask) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        // Update the task
        let failure: string | null = null;
        await updateUserTask(userId, taskId, (task) => {
            if (args.name !== undefined) task.name = textify(args.name);
            if (args.status !== undefined) task.status = args.status as TaskStatus;
            if (args.annoyance !== undefined) task.annoyance = args.annoyance as 'low' | 'med' | 'high';
            if (args.due_at !== undefined) {
                task.dueAt = args.due_at ? new Date(args.due_at) : undefined;
            }
            // Empty string must be a full no-op — before this guard it kept
            // pingAt but still force-reset status to 'pending'.
            let bumped = false;
            if (args.ping_at) {
                const newPing = new Date(args.ping_at);
                // Don't let a reminder be scheduled PAST the deadline: it would
                // fire after dueAt, where the trigger prompt auto-fails it — a
                // task pushed past its own deadline, never reminded. Mirrors the
                // ceiling RescheduleTaskPing already enforces (tools.tasks.ts).
                // Compared against the effective dueAt (after any due_at update
                // in this same call).
                if (task.dueAt && newPing.getTime() > task.dueAt.getTime()) {
                    failure = `ping_at ${args.ping_at} is after the task's dueAt ${task.dueAt.toISOString()} — the reminder would fire past the deadline. Pick an earlier time, or move due_at too.`;
                    return;
                }
                task.pingAt = newPing;
                task.status = 'pending'; // Reset status to pending if ping_at is updated
                // postponeCount tracks how many times a reminder was pushed —
                // the real "postponed again" signal. Previously it only bumped
                // on due_at changes, so ping_at-only reschedules (the common
                // postpone) left it stuck at 0.
                task.postponeCount = (task.postponeCount ?? 0) + 1;
                bumped = true;
            }
            if (args.requires_action !== undefined) task.requiresAction = args.requires_action;
            if (args.due_at && !bumped) {
                task.postponeCount = (task.postponeCount ?? 0) + 1;
            }
        });
        if (failure) {
            throw new Error(failure);
        }

        // Get the updated task
        const updatedTask = await getTask(userId, taskId);

        return {
            success: true,
            task: updatedTask,
            message: `Task "${updatedTask?.name}" updated successfully`
        };
    }
};

/** Narrow, side-effect-free reschedule for background maintenance (collision
 * fixer). Unlike UpdateTask, it NEVER changes status: compare-and-set on
 * status==='pending' at write time, so it cannot resurrect a task the minute
 * tick fired (or the user completed) while the silent AI call was in flight.
 * Rejects moves into the past and past the task's dueAt — deterministic
 * enforcement of what COLLISION_FIX_PROMPT could previously only ask for. */
export const RescheduleTaskPing: Tool = {
    name: 'RescheduleTaskPing',
    description: 'Move a PENDING task\'s next reminder time (ping_at) without touching anything else. Fails if the task is not pending anymore, if ping_at is in the past, or if it is after the task\'s due date. Prefer UpdateTask for user-requested changes; this tool is for schedule deconfliction.',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to reschedule'
            },
            ping_at: {
                type: 'string',
                description: 'The new reminder time in ISO format (must be in the future, and before due_at if set)',
                format: 'date-time'
            }
        },
        required: ['task_id', 'ping_at']
    },
    execute: async (args: { userId: number; task_id: string; ping_at: string }) => {
        const userId = args.userId;
        assertParseableDate(args.ping_at, 'ping_at');
        const newPingAt = new Date(args.ping_at);
        if (newPingAt.getTime() <= Date.now()) {
            throw new Error(`ping_at must be in the future (got ${args.ping_at})`);
        }

        const existing = await getTask(userId, args.task_id);
        if (!existing) {
            throw new Error(`Task with ID ${args.task_id} not found`);
        }

        // Both guards live INSIDE the fresh read so nothing can change between
        // validation and write: status compare-and-set (a fired/completed task
        // must never be resurrected) and the dueAt ceiling (a reminder past
        // the deadline would be auto-failed by the trigger prompt).
        let failure: string | null = null;
        await updateUserTask(userId, args.task_id, (task) => {
            if (task.status !== 'pending') {
                failure = `Task ${args.task_id} is no longer pending — it fired or was completed in the meantime. Leave it alone; use UpdateTask only if the user explicitly asked to reschedule it.`;
                return;
            }
            if (task.dueAt && newPingAt.getTime() > task.dueAt.getTime()) {
                failure = `ping_at ${args.ping_at} is after the task's dueAt ${task.dueAt.toISOString()} — the reminder would fire past the deadline. Pick an earlier time.`;
                return;
            }
            task.pingAt = newPingAt;
        });
        if (failure) {
            throw new Error(failure);
        }

        const updated = await getTask(userId, args.task_id);
        return {
            success: true,
            task: updated,
            message: `Task "${updated?.name}" reminder moved to ${args.ping_at}`
        };
    }
};

export const MarkTaskComplete: Tool = {
    name: 'MarkTaskComplete',
    description: 'Mark a task as completed and update routine stats if applicable',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to mark as completed'
            }
        },
        required: ['task_id']
    },
    execute: async (args: { userId: string; task_id: string }) => {
        const userId = parseInt(args.userId);
        const taskId = args.task_id;

        // Check if task exists
        const existingTask = await getTask(userId, taskId);
        if (!existingTask) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        // Update the task status to completed
        await updateUserTask(userId, taskId, (task) => {
            task.status = 'completed';
        });

        // If task has a routineId, update routine stats
        if (existingTask.routineId) {
            await updateUserRoutine(userId, existingTask.routineId, (routine) => {
                routine.stats.completed += 1;
            });
        }

        // Get the updated task
        const updatedTask = await getTask(userId, taskId);

        return {
            success: true,
            task: updatedTask,
            routineUpdated: !!existingTask.routineId,
            message: `Task "${updatedTask?.name}" marked as completed${existingTask.routineId ? ' and routine stats updated' : ''}`
        };
    }
};

export const MarkTaskFailed: Tool = {
    name: 'MarkTaskFailed',
    description: 'Mark a task as failed and update routine stats if applicable',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to mark as failed'
            }
        },
        required: ['task_id']
    },
    execute: async (args: { userId: string; task_id: string }) => {
        const userId = parseInt(args.userId);
        const taskId = args.task_id;

        // Check if task exists
        const existingTask = await getTask(userId, taskId);
        if (!existingTask) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        // Update the task status to failed
        await updateUserTask(userId, taskId, (task) => {
            task.status = 'failed';
        });

        // If task has a routineId, update routine stats
        if (existingTask.routineId) {
            await updateUserRoutine(userId, existingTask.routineId, (routine) => {
                routine.stats.failed += 1;
            });
        }

        // Get the updated task
        const updatedTask = await getTask(userId, taskId);

        return {
            success: true,
            task: updatedTask,
            routineUpdated: !!existingTask.routineId,
            message: `Task "${updatedTask?.name}" marked as failed${existingTask.routineId ? ' and routine stats updated' : ''}`
        };
    }
};

export const DeleteTask: Tool = {
    name: 'DeleteTask',
    description: 'Delete a task by its ID',
    parameters: {
        type: 'object',
        properties: {
            task_id: {
                type: 'string',
                description: 'The ID of the task to delete'
            }
        },
        required: ['task_id']
    },
    execute: async (args: { userId: string; task_id: string }) => {
        const userId = parseInt(args.userId);
        const taskId = args.task_id;

        // Check if task exists
        const existingTask = await getTask(userId, taskId);
        if (!existingTask) {
            throw new Error(`Task with ID ${taskId} not found`);
        }

        // Delete the task
        await removeUserTask(userId, taskId);

        return {
            success: true,
            deleted_task: existingTask,
            message: `Task "${existingTask.name}" deleted successfully`
        };
    }
};

export const GetTasksByRoutine: Tool = {
    name: 'GetTasksByRoutine',
    description: 'Fetch all tasks for a specific routine',
    parameters: {
        type: 'object',
        properties: {
            routine_id: {
                type: 'string',
                description: 'The ID of the routine to get tasks for'
            }
        },
        required: ['routine_id']
    },
    execute: async (args: { userId: string; routine_id: string }) => {
        const userId = parseInt(args.userId);
        const routineId = args.routine_id;

        const allTasks = await getAllTasks(userId);
        const routine = await getRoutine(userId, routineId);
        const routineTasks = allTasks.filter(task => task.routineId === routineId);

        return {
            tasks: routineTasks,
            routine: routine || null,
            count: routineTasks.length,
        };
    }
};