/**
 * AdminJS Dashboard Configuration
 * Contech IoT Smart Home Automation Server
 */

'use strict';

const path = require('path');
const bcrypt = require('bcryptjs');
const MongoStore = require('connect-mongo');
const otaPageHandler = require('../admin/otaPageHandler');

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
  const ComponentLoader = AdminJSModule.ComponentLoader;

  const componentLoader = new ComponentLoader();
  const ContechDashboard = componentLoader.add(
    'ContechDashboard',
    path.join(__dirname, '..', 'admin', 'components', 'Dashboard')
  );
  const ContechOtaPage = componentLoader.add(
    'ContechOtaPage',
    path.join(__dirname, '..', 'admin', 'components', 'OtaPage')
  );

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
      favicon: '/favicon.png',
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
    componentLoader,
    dashboard: {
      component: ContechDashboard,
      handler: async () => {
        const [
          users,
          apartments,
          rooms,
          devices,
          onlineDevices,
          tasks,
          subscriptions,
          activeSubscriptions,
          payments,
          images,
          recentUsers,
          recentActivity
        ] = await Promise.all([
          User.countDocuments(),
          Apartment.countDocuments(),
          Room.countDocuments(),
          Device.countDocuments(),
          Device.countDocuments({ isOnline: true }),
          Task.countDocuments(),
          Subscription.countDocuments(),
          Subscription.countDocuments({ status: 'active' }),
          Payment.countDocuments(),
          Image.countDocuments(),
          User.find().sort({ _id: -1 }).limit(5).select('name email role active').lean(),
          AdminActivityLog.find()
            .sort({ timestamp: -1 })
            .limit(5)
            .populate('admin', 'name email')
            .lean()
        ]);

        return {
          generatedAt: new Date().toISOString(),
          stats: {
            users,
            apartments,
            rooms,
            devices,
            onlineDevices,
            tasks,
            subscriptions,
            activeSubscriptions,
            payments,
            images
          },
          recentUsers,
          recentActivity: recentActivity.map((entry) => ({
            _id: String(entry._id),
            action: entry.action,
            details: entry.details || '',
            timestamp: entry.timestamp,
            admin: entry.admin
              ? { name: entry.admin.name, email: entry.admin.email }
              : null
          })),
          system: {
            node: process.version,
            uptimeSeconds: Math.floor(process.uptime()),
            memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
            mongo: ['disconnected', 'connected', 'connecting', 'disconnecting'][User.db.readyState] || 'unknown'
          }
        };
      }
    },
    locale: {
      language: 'en',
      translations: {
        en: {
          pages: {
            ota: 'OTA Firmware'
          },
          components: {
            Login: {
              welcomeHeader: 'Contech IoT',
              welcomeMessage: 'Smart home automation control panel. Sign in to manage users, devices, automation, and subscriptions.'
            }
          }
        }
      }
    },
    pages: {
      ota: {
        component: ContechOtaPage,
        handler: otaPageHandler,
        icon: 'HardDrive'
      }
    },
    resources: [
      {
        resource: User,
        options: {
          navigation: { name: 'User & Access', icon: 'User' },
          listProperties: ['email', 'name', 'role', 'active', 'emailActivated', 'createdAt'],
          properties: {
            password: { isVisible: { list: false, edit: true, filter: false, show: false } }
          }
        }
      },
      {
        resource: Apartment,
        options: {
          navigation: { name: 'Smart Home', icon: 'Home' },
          listProperties: ['name', 'creator', 'rooms', 'createdAt']
        }
      },
      {
        resource: Room,
        options: {
          navigation: { name: 'Smart Home', icon: 'Grid' },
          listProperties: ['name', 'type', 'apartment', 'creator', 'esp_component_connected', 'createdAt'],
          properties: {
            roomPassword: { isVisible: false },
            roomSecretHash: { isVisible: false },
            roomSecretVersion: { isVisible: false },
            roomSecretRotatedAt: { isVisible: false },
            mqttProvisioningError: { isVisible: false },
            localKey: { isVisible: false },
            localKeyDeviceId: { isVisible: false },
            localKeyVersion: { isVisible: false },
            localKeyUpdatedAt: { isVisible: false },
            localKeyUpdatedBy: { isVisible: false }
          }
        }
      },
      {
        resource: Device,
        options: {
          navigation: { name: 'Smart Home', icon: 'Cpu' },
          listProperties: ['name', 'type', 'status', 'isOnline', 'room']
        }
      },
      {
        resource: Task,
        options: {
          navigation: { name: 'Smart Home', icon: 'Clock' },
          listProperties: ['name', 'status', 'nextExecution', 'timezone', 'device', 'creator']
        }
      },
      {
        resource: SubscriptionLimits,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Layers' },
          listProperties: ['planName', 'isActive', 'description', 'lastUpdated']
        }
      },
      {
        resource: SubscriptionPlan,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Tag' },
          listProperties: ['name', 'price', 'billingCycle', 'status', 'trialPeriod']
        }
      },
      {
        resource: Subscription,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Calendar' },
          listProperties: ['user', 'subscriptionPlan', 'status', 'startDate', 'renewalDate', 'autoRenew']
        }
      },
      {
        resource: Payment,
        options: {
          navigation: { name: 'Subscriptions', icon: 'DollarSign' },
          listProperties: ['user', 'amount', 'currency', 'paymentStatus', 'paymentMethod', 'createdAt']
        }
      },
      {
        resource: Invoice,
        options: {
          navigation: { name: 'Subscriptions', icon: 'FileText' },
          listProperties: ['user', 'amount', 'currency', 'status', 'issueDate']
        }
      },
      {
        resource: Coupon,
        options: {
          navigation: { name: 'Subscriptions', icon: 'Percent' },
          listProperties: ['code', 'discountType', 'discountValue', 'expirationDate', 'usedCount']
        }
      },
      {
        resource: Feature,
        options: {
          navigation: { name: 'Subscriptions', icon: 'List' },
          listProperties: ['name', 'description']
        }
      },
      {
        resource: AdminActivityLog,
        options: {
          navigation: { name: 'System Management', icon: 'Clipboard' },
          listProperties: ['admin', 'action', 'timestamp']
        }
      },
      {
        resource: AccessToken,
        options: {
          navigation: { name: 'User & Access', icon: 'Key' },
          listProperties: ['userId', 'clientId', 'scope', 'expiresAt', 'isRevoked', 'createdAt'],
          properties: {
            token: { isVisible: { list: false, show: false, edit: false, filter: false } },
            refreshToken: { isVisible: { list: false, show: false, edit: false, filter: false } }
          }
        }
      },
      {
        resource: AuthorizationCode,
        options: {
          navigation: { name: 'User & Access', icon: 'Shield' },
          listProperties: ['userId', 'clientId', 'redirectUri', 'scope', 'expiresAt', 'createdAt'],
          properties: {
            code: { isVisible: { list: false, show: false, edit: false, filter: false } }
          }
        }
      },
      {
        resource: Image,
        options: {
          navigation: { name: 'System Management', icon: 'Image' },
          listProperties: ['type', 'title', 'url', 'isActive', 'createdAt']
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
            return {
              _id: user._id.toString(),
              id: user._id.toString(),
              email: user.email,
              role: user.role,
              name: user.name
            };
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
    },
    // The OTA page uploads three small files; keep multipart files bounded
    // without enabling `multiples` globally, which would change the shape of
    // AdminJS resource upload fields.
    {
      maxFileSize: 2 * 1024 * 1024
    }
  );

  return { adminJs, router };
}

module.exports = setupAdminJS;
