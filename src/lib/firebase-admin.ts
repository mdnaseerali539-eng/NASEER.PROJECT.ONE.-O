import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

export const FIREBASE_PROJECT_ID = 'sbit-attendance-73fa8';

const app = getApps().length
  ? getApp()
  : initializeApp({
      projectId: FIREBASE_PROJECT_ID,
    });

export const adminAuth = getAuth(app);
export const adminDb = getFirestore(app);

