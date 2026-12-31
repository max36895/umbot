import { demoProvider, serviceStatus } from './agent';
import { serveAgentBot } from './app';

// Change this one provider to connect your existing agent (see README).
// The default is deterministic and does NOT call a real AI model.
serveAgentBot(demoProvider, [serviceStatus]);
