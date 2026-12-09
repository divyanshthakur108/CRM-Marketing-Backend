import { Types } from 'mongoose';
import { Appointment } from '../../models/Appointment.js';
import { Notification } from '../../models/Notification.js';
import { IJob } from '../../models/Job.js';

export interface ReminderResult {
  status: 'notified' | 'skipped';
  reason?: string;
}

/**
 * Runs when an appointment's reminder time arrives. It tells the team (in-app notification) that a site
 * visit is coming up. It does nothing if the visit was cancelled, completed or deleted in the meantime.
 *
 * It does not message the buyer: WhatsApp sending is still a simulation, and a reminder that was never
 * delivered must not be recorded as sent. That step belongs with the real WhatsApp connection.
 */
export async function processAppointmentReminder(job: IJob): Promise<ReminderResult> {
  const { appointmentId } = job.payload as { appointmentId?: string };
  if (!appointmentId || !Types.ObjectId.isValid(appointmentId)) {
    return { status: 'skipped', reason: 'no appointment id in the job' };
  }

  // Scoped to the job's own organization
  const appointment = await Appointment.findOne({ _id: appointmentId, organizationId: job.organizationId });
  if (!appointment) return { status: 'skipped', reason: 'appointment no longer exists' };
  if (appointment.status !== 'Scheduled') return { status: 'skipped', reason: `appointment is ${appointment.status}` };

  const date = appointment.appointmentDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  const host = appointment.assignedAgentName ? ` Host: ${appointment.assignedAgentName}.` : '';
  await Notification.create({
    organizationId: appointment.organizationId,
    title: 'Site visit coming up',
    message: `${appointment.leadName} is booked to visit ${appointment.projectName} on ${date}, ${appointment.timeSlot}.${host}`,
    category: 'SYSTEM',
    link: '/appointments',
    metadata: { appointmentId: appointment._id.toString(), jobId: job._id.toString() },
  });
  return { status: 'notified' };
}
