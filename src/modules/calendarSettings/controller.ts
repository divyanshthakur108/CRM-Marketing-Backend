import { Request, Response } from 'express';
import { calendarSettingsService } from './service.js';
import { calendarSettingsSchema } from './validation.js';
import { AppError } from '../../utils/AppError.js';
import { sendSuccess } from '../../utils/response.js';

class CalendarSettingsController {
  private who(req: Request) {
    const organizationId = req.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) throw AppError.unauthorized('Organization context required');
    return { organizationId: String(organizationId), userId: String(userId) };
  }

  public get = async (req: Request, res: Response): Promise<void> => {
    const { organizationId, userId } = this.who(req);
    sendSuccess(res, await calendarSettingsService.get(organizationId, userId));
  };

  public save = async (req: Request, res: Response): Promise<void> => {
    const { organizationId, userId } = this.who(req);
    const input = calendarSettingsSchema.parse(req.body);
    sendSuccess(res, await calendarSettingsService.save(organizationId, userId, input));
  };
}

export const calendarSettingsController = new CalendarSettingsController();
