import { Router } from 'express';
import {
  clearMockSmsHandler,
  clearMockWebhooksHandler,
  listDeliveriesHandler,
  listMockEmailsHandler,
  listMockSmsHandler,
  listMockWebhooksHandler,
  receiveMockWebhookHandler,
  testIntegrationHandler,
} from '../controllers/integrationController.js';
import { requireAuth } from '../middleware/auth.js';

export const integrationRouter = Router();

// Outbound delivery logs & direct connectivity test
integrationRouter.get('/deliveries', requireAuth, listDeliveriesHandler);
integrationRouter.post('/test', requireAuth, testIntegrationHandler);

// Mock SMS & Email outboxes
integrationRouter.get('/sms', requireAuth, listMockSmsHandler);
integrationRouter.delete('/sms', requireAuth, clearMockSmsHandler);
integrationRouter.get('/emails', requireAuth, listMockEmailsHandler);

// Built-in Mock Webhook Sink (POST/PUT/PATCH are public so external/internal HTTP hooks succeed)
integrationRouter.post('/mock-webhook', receiveMockWebhookHandler);
integrationRouter.put('/mock-webhook', receiveMockWebhookHandler);
integrationRouter.patch('/mock-webhook', receiveMockWebhookHandler);
integrationRouter.get('/mock-webhook', requireAuth, listMockWebhooksHandler);
integrationRouter.delete('/mock-webhook', requireAuth, clearMockWebhooksHandler);
