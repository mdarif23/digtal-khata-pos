import { createAssistantRegistry } from "./aiTools.js";
import { businessTools } from "./aiBusinessTools.js";
import { advancedTools } from "./aiAdvancedTools.js";

export const businessRegistry = createAssistantRegistry([...businessTools, ...advancedTools]);
