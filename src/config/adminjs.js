/**
 * AdminJS Dashboard Configuration
 * Contech IoT Smart Home Automation Server
 */

'use strict';

const bcrypt = require('bcryptjs');
const MongoStore = require('connect-mongo');

// Load Mongoose Models
const User = require('../models/User');
const Apartment = require('../models/Apartment');
const Room = require('../models/Room');
const Device = require('../models/Device');
const Task = require('../models/Task');
const SubscriptionLimits = require('../models/SubscriptionLimits');
const AccessToken = require('../models/AccessToken');
const AuthorizationCode = require('../models/AuthorizationCode');
const Image = require('../models/Image');
const {
  SubscriptionPlan,
  Subscription,
  Payment,
  Invoice,
  Coupon,
  Feature,
  AdminActivityLog
} = require('../models/subscriptionSystemModels');

/**
 * Initialize AdminJS Dashboard Router
 */
async function setupAdminJS() {
  const AdminJSModule = await import('adminjs');
  const AdminJS = AdminJSModule.default || AdminJSModule;

  const AdminJSMongooseModule = await import('@adminjs/mongoose');
  const AdminJSMongoose = AdminJSMongooseModule.default || AdminJSMongooseModule;
  AdminJS.registerAdapter(AdminJSMongoose);

  const AdminJSExpressModule = await import('@adminjs/express');
  const AdminJSExpress = AdminJSExpressModule.default || AdminJSExpressModule;

  const adminJs = new AdminJS({
    rootPath: '/admin',
    branding: {
      companyName: 'Contech IoT Admin',
      logo: false,
      withMadeWithLove: false,
      // Keep the Contech accent colours, but leave AdminJS's default
      // backgrounds and text colours alone. Overriding only `bg`/`surface`
      // left `container` and `sidebar` white while `text` was near-white,
      // which made the login card and tables unreadable.
      theme: {
        colors: {
          primary100: '#6366f1',
          primary80: '#4f46e5',
          primary60: '#4338ca',
          primary40: '#3730a3',
          primary20: '#312e81',
          accent: '#06b6d4'
        }
      }
    },
    resources: [
      {
        resource: User,
        options: {
          navigation: { name: 'User & Access', icon: 'User' },
          properties: {
            password: { isVisible: { list: false, edit: true, filter: false, show: false } }
          }
        }
      },
      {
        resource: Apartment,
        options: {
          navigation: { name: 'Smart Home', icon: 'Home' }
        }
      },
      {
        resource: Room,
        options: {
          navigation: { name: 'Smart Home', icon: 'Grid' }
        }
      },
      {
        resource: Device,
        options: {
          navigation: { name: 'Smart Home', icon: 'Cpu' },
          listProperties: ['_id', 'name', 'type', 'status', 'isOnline', 'order', 'room']
        }
      },
      {
        resource: Task,
        options: {
          navigation: { name: 'Smart Home', icon: 'Clock' },
          listProperties: ['_id', 'name', 'status', 'nextExecution', 'timezone', 'device', 'creator']
        }
      },
      {
        resource: SubscriptionLimits,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Layers' }
        }
      },
      {
        resource: SubscriptionPlan,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Tag' }
        }
      },
      {
        resource: Subscription,
        options: {
          navigation: { name: 'Subscriptions', icon: 'CalendarCheck' }
        }
      },
      {
        resource: Payment,
        options: {
          navigation: { name: 'Subscriptions', icon: 'CurrencyDollar' }
        }
      },
      {
        resource: Invoice,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Receipt' }
        }
      },
      {
        resource: Coupon,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Ticket' }
        }
      },
      {
        resource: Feature,
        options: {
          navigation: { name: 'Subscriptions', icon: 'List' }
        }
      },
      {
        resource: AdminActivityLog,
        options: {
          navigation: { name: 'Subscriptions', icon: 'ClipboardList' }
        }
      },
      {
        resource: AccessToken,
        options: {
          navigation: { name: 'User & Access', icon: 'Key' }
        }
      },
      {
        resource: AuthorizationCode,
        options: {
          navigation: { name: 'User & Access', icon: 'Shield' }
        }
      },
      {
        resource: Image,
        options: {
          navigation: { name: 'System Management', icon: 'Image' }
        }
      }
    ]
  });

  // AdminJS router with Authentication
  const router = AdminJSExpress.buildAuthenticatedRouter(
    adminJs,
    {
      authenticate: async (email, password) => {
        try {
          const user = await User.findOne({ email: email.toLowerCase() });
          if (!user || !user.active) return null;

          // Admin role check
          if (user.role !== 'admin') return null;

          const isMatch = await bcrypt.compare(password, user.password);
          if (isMatch) {
            return { email: user.email, role: user.role, name: user.name };
          }
          return null;
        } catch (error) {
          return null;
        }
      },
      // JWT_SECRET is validated as required at startup (src/config/env.js), so
      // there is no insecure fallback secret to accidentally ship.
      cookiePassword: process.env.JWT_SECRET,
      cookieName: 'adminjs_session'
    },
    null,
    {
      resave: false,
      saveUninitialized: false,
      secret: process.env.JWT_SECRET,
      // Persist sessions in MongoDB instead of express-session's in-memory
      // MemoryStore, which leaks memory and drops every session on restart.
      store: MongoStore.create({
        mongoUrl: process.env.MONGODB_URI,
        collectionName: 'adminjs_sessions',
        ttl: 6 * 24 * 60 * 60
      })
    }
  );

  return { adminJs, router };
}

module.exports = setupAdminJS;
