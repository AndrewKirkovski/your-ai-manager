import {Tool} from "./tool.types";
import {getRecentImages} from "./userStore";
import {getMediaParser} from "./mediaParser";

export const AnalyzeImage: Tool = {
    name: 'AnalyzeImage',
    description: 'Look at a recently sent photo with a specific focus/prompt. Returns the photo itself for you to inspect. Use when the user asks about a previous photo (e.g., count calories, read text, identify objects, evaluate mood of people in the photo).',
    parameters: {
        type: 'object',
        properties: {
            prompt: {
                type: 'string',
                description: 'What to focus on when analyzing the image (e.g., "Count calories in this meal", "Read the text in this screenshot", "What brand is this product?")'
            },
            image_index: {
                type: 'number',
                description: 'Which recent image to analyze (0 = most recent, 1 = second most recent, etc.). Defaults to 0.'
            }
        },
        required: ['prompt']
    },
    execute: async (args: { userId: number; prompt: string; image_index?: number }) => {
        const index = args.image_index ?? 0;
        if (!Number.isInteger(index) || index < 0) {
            return { success: false, message: 'image_index must be a non-negative integer.' };
        }
        const images = await getRecentImages(args.userId, index + 1);

        if (images.length === 0) {
            return { success: false, message: 'No recent images found. Ask the user to send a photo first.' };
        }

        if (index >= images.length) {
            return { success: false, message: `Only ${images.length} recent image(s) available. Use image_index 0-${images.length - 1}.` };
        }

        const image = images[index];
        const mediaParser = getMediaParser();

        try {
            const photo = await mediaParser.downloadPhoto(image.fileId);
            return {
                success: true,
                prompt: args.prompt,
                images: [photo],
                image_info: {
                    original_caption: image.caption,
                    original_description: image.description,
                    sent_at: image.timestamp.toISOString(),
                }
            };
        } catch {
            return {
                success: false,
                message: 'Could not download this photo. Ask the user to send it again.'
            };
        }
    }
};
