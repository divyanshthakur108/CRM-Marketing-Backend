import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { Organization, Appointment, Job, Notification } from '../src/models/index.js';
import { processNextJob, WORKER_QUEUES } from '../src/worker.js';
import { processAppointmentReminder } from '../src/modules/appointments/reminderService.js';

describe('appointment reminders', () => {
  let mongo: MongoMemoryServer;
  let orgA: mongoose.Types.ObjectId;
  let orgB: mongoose.Types.ObjectId;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  beforeEach(async () => {
    await Promise.all([Organization.deleteMany({}), Appointment.deleteMany({}), Job.deleteMany({}), Notification.deleteMany({})]);
    orgA = (await Organization.create({ name: 'A', slug: 'a', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    orgB = (await Organization.create({ name: 'B', slug: 'b', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
  });

  async function book(status: 'Scheduled' | 'Cancelled' | 'Completed' = 'Scheduled', nextRunAt = new Date(Date.now() - 1000)) {
    const appt = await Appointment.create({
      organizationId: orgA, leadName: 'Asha Rao', leadPhone: '+91 90000 00001', projectName: 'The Palm',
      appointmentDate: new Date(Date.now() + 3 * 3600 * 1000), timeSlot: '11:00 AM', status, assignedAgentName: 'Ravi',
    });
    const job = await Job.create({
      organizationId: orgA, idempotencyKey: `appointment-reminder-${appt._id}`, queueName: 'reminders', jobType: 'APPOINTMENT_REMINDER',
      status: 'PENDING', payload: { appointmentId: appt._id.toString() }, nextRunAt,
    });
    return { appt, job };
  }

  it('the worker serves the reminders queue (it used to poll only media-rendering)', () => {
    expect(WORKER_QUEUES).toContain('reminders');
    expect(WORKER_QUEUES).toContain('media-rendering');
  });

  it('a due reminder creates a team notification and the job completes as notified', async () => {
    const { job } = await book();
    const done = await processNextJob('reminders');
    expect(done?.status).toBe('COMPLETED');
    expect(done?.result).toMatchObject({ status: 'notified' });
    const notes = await Notification.find({ organizationId: orgA });
    expect(notes).toHaveLength(1);
    expect(notes[0].title).toBe('Site visit coming up');
    expect(notes[0].message).toContain('Asha Rao');
    expect(notes[0].message).toContain('The Palm');
    expect(notes[0].message).toContain('11:00 AM');
    expect(notes[0].link).toBe('/appointments');
    expect((await Job.findById(job._id))?.status).toBe('COMPLETED');
  });

  it('the notification goes only to the appointment\'s own organization', async () => {
    await book();
    await processNextJob('reminders');
    expect(await Notification.countDocuments({ organizationId: orgB })).toBe(0);
  });

  it('a reminder that is not due yet is left alone', async () => {
    await book('Scheduled', new Date(Date.now() + 60 * 60 * 1000));
    expect(await processNextJob('reminders')).toBeNull();
    expect(await Notification.countDocuments()).toBe(0);
  });

  it('a cancelled or completed visit gets no notification', async () => {
    for (const status of ['Cancelled', 'Completed'] as const) {
      await Job.deleteMany({});
      await book(status);
      const done = await processNextJob('reminders');
      expect(done?.result).toMatchObject({ status: 'skipped' });
    }
    expect(await Notification.countDocuments()).toBe(0);
  });

  it('skips safely when the appointment was deleted or the job has no id', async () => {
    const { appt, job } = await book();
    await Appointment.deleteOne({ _id: appt._id });
    expect(await processAppointmentReminder(job)).toMatchObject({ status: 'skipped' });
    const noId = await Job.create({ organizationId: orgA, idempotencyKey: 'x', queueName: 'reminders', jobType: 'APPOINTMENT_REMINDER', status: 'PENDING', payload: {} });
    expect(await processAppointmentReminder(noId)).toMatchObject({ status: 'skipped' });
  });

  it('an appointment in another organization is never notified from this organization\'s job', async () => {
    const other = await Appointment.create({ organizationId: orgB, leadName: 'Other', leadPhone: '1', projectName: 'P', appointmentDate: new Date(), timeSlot: '9', status: 'Scheduled' });
    const job = await Job.create({ organizationId: orgA, idempotencyKey: 'cross', queueName: 'reminders', jobType: 'APPOINTMENT_REMINDER', status: 'PENDING', payload: { appointmentId: other._id.toString() } });
    expect(await processAppointmentReminder(job)).toMatchObject({ status: 'skipped' });
    expect(await Notification.countDocuments()).toBe(0);
  });
});
