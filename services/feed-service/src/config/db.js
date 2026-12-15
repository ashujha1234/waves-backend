import mongoose from 'mongoose';

import { env } from './env.js';
import { logger } from '../utils/logger.js';

const READY_STATES = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
  99: 'uninitialized',
};

mongoose.set('strictQuery', true);

export const connectDatabase = async () => {
  mongoose.connection.on('connected', () =>
    logger.info(`MongoDB connected (db: ${mongoose.connection.name})`)
  );
  mongoose.connection.on('disconnected', () => logger.warn('MongoDB disconnected'));
  mongoose.connection.on('error', (error) => logger.error('MongoDB error:', error.message));

  await mongoose.connect(env.mongo.uri, {
    maxPoolSize: env.mongo.maxPoolSize,
    serverSelectionTimeoutMS: env.mongo.serverSelectionTimeoutMS,
  });

  return mongoose.connection;
};

export const disconnectDatabase = async () => {
  await mongoose.connection.close(false);
  logger.info('MongoDB connection closed');
};

export const getDatabaseState = () => READY_STATES[mongoose.connection.readyState] || 'unknown';

export const pingDatabase = async () => {
  if (mongoose.connection.readyState !== 1) return false;
  try {
    await mongoose.connection.db.admin().command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
};
