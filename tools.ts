import {ChatCompletionTool} from "openai/resources/chat/completions";
import {get_current_time} from "./tools.meta";
import {SetProactiveSilence} from './tools.silence';
import {
    AddTask,
    GetTaskById,
    GetTasksByIdList,
    GetTasksByRoutine,
    GetTasksByStatus,
    MarkTaskComplete,
    MarkTaskFailed,
    RescheduleTaskPing,
    UpdateTask,
    DeleteTask
} from "./tools.tasks";
import {
    AddRoutine,
    GetRoutineById,
    ListRoutines,
    UpdateRoutine,
    DeleteRoutine
} from "./tools.routines";
import {
    UpdateMemory,
    GetMemory,
    ListMemory,
    DeleteMemory
} from "./tools.memory";
import {
    SetGoal,
    GetGoal,
    ClearGoal,
    SetReplyTokenBudget,
    GetReplyTokenBudget,
    GrantMoreTokens
} from "./tools.user";
import {
    WebSearch,
    SearchImages
} from "./tools.search";
import {
    ReverseGeocode,
    SearchNearbyPlaces,
    GetLocationSummary
} from "./tools.location";
import { GetWeather } from "./tools.weather";
import { AnalyzeImage } from "./tools.image";
import { TrackStat, GetStatHistory, GetStatEntry, UpdateStatEntry, DeleteStatEntry, ListTrackedStats, GenerateStatChart } from "./tools.stats";
import {
    LuxmedLogin, LuxmedSearchSlots, LuxmedBookSlot, LuxmedCancelBooking,
    LuxmedMyBookings, LuxmedListCities, LuxmedListServices, LuxmedSetPreferences,
    LuxmedMonitorSlot, LuxmedStopMonitoring, LuxmedListMonitorings
} from "./tools.luxmed";
import { GetDirections } from "./tools.directions";
import { SaveAddress, ListAddresses, DeleteAddress } from "./tools.address";
import {
    UpdateStickerCache,
    DeleteStickerCache,
    FindStickerInCache,
    EchoStickerToUser,
    SendStickerToUser,
    SendStickerById,
    SuggestExpressions,
} from "./tools.stickercache";
import { GetTokenUsage } from "./tools.tokens";
import { LuxmedDraftAvailability, LuxmedSaveBookingLocation, LuxmedAvailabilityStatus, LuxmedPreviewAvailability, LuxmedPauseSmartBooking, LuxmedKeepAvailabilityHold } from './tools.luxmedSmart';
import { LuxmedSetScheduleAppointment, LuxmedListScheduleAppointments, LuxmedDeleteScheduleAppointment } from './tools.scheduleAppointments';

export const tools = {
    SetProactiveSilence,
    get_current_time,
    // Task tools
    GetTaskById,
    GetTasksByIdList,
    GetTasksByStatus,
    GetTasksByRoutine,
    AddTask,
    UpdateTask,
    RescheduleTaskPing,
    MarkTaskComplete,
    MarkTaskFailed,
    DeleteTask,
    // Routine tools
    AddRoutine,
    GetRoutineById,
    ListRoutines,
    UpdateRoutine,
    DeleteRoutine,
    // Memory tools
    UpdateMemory,
    GetMemory,
    ListMemory,
    DeleteMemory,
    // User/Goal tools
    SetGoal,
    GetGoal,
    ClearGoal,
    SetReplyTokenBudget,
    GetReplyTokenBudget,
    GrantMoreTokens,
    // Search tools
    WebSearch,
    SearchImages,
    // Weather tools
    GetWeather,
    // Location tools
    ReverseGeocode,
    SearchNearbyPlaces,
    GetLocationSummary,
    // Image tools
    AnalyzeImage,
    // Stat tracking tools
    TrackStat,
    GetStatHistory,
    GetStatEntry,
    UpdateStatEntry,
    DeleteStatEntry,
    ListTrackedStats,
    GenerateStatChart,
    // LuxMed appointment tools
    LuxmedLogin,
    LuxmedSearchSlots,
    LuxmedBookSlot,
    LuxmedCancelBooking,
    LuxmedMyBookings,
    LuxmedListCities,
    LuxmedListServices,
    LuxmedSetPreferences,
    LuxmedMonitorSlot,
    LuxmedStopMonitoring,
    LuxmedListMonitorings,
    LuxmedDraftAvailability,
    LuxmedSaveBookingLocation,
    LuxmedAvailabilityStatus,
    LuxmedPreviewAvailability,
    LuxmedPauseSmartBooking,
    LuxmedKeepAvailabilityHold,
    LuxmedSetScheduleAppointment,
    LuxmedListScheduleAppointments,
    LuxmedDeleteScheduleAppointment,
    // Directions & Maps
    GetDirections,
    // Address management
    SaveAddress,
    ListAddresses,
    DeleteAddress,
    // Sticker / custom-emoji cache
    UpdateStickerCache,
    DeleteStickerCache,
    FindStickerInCache,
    EchoStickerToUser,
    SendStickerToUser,        // legacy fallback (vibe-query → Haiku rank → send)
    SendStickerById,          // primary natural-flow path: pick from catalog, send directly
    SuggestExpressions,       // batch helper for multi-intent replies
    // Token usage
    GetTokenUsage,
} as const;



export const executeTool = async (toolName: keyof typeof tools, argumentsStr: string, userId: number) => {
    try {
        const tool = tools[toolName];
        const args = JSON.parse(argumentsStr || '{}');
        return await tool.execute({
            ...args,
            userId
        });
    } catch (error) {
        throw new Error(`Failed to execute tool '${toolName}': ${error instanceof Error ? error.message : String(error)}`);
    }
}

export const getAllToolDefinitions = () => {
    return Object.values(tools).map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
        }
    } as ChatCompletionTool));
}
