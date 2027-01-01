import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  H2,
  H3,
  Loader,
  Text,
  Icon,
} from '@adminjs/design-system';

const getRootPath = () => (
  (typeof window !== 'undefined'
    && window.REDUX_STATE
    && window.REDUX_STATE.paths
    && window.REDUX_STATE.paths.rootPath)
  || '/admin'
);

const resourceUrl = (resourceId) => `${getRootPath()}/resources/${resourceId}`;

const formatUptime = (seconds) => {
  if (!Number.isFinite(seconds)) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [
    days ? `${days}d` : null,
    hours ? `${hours}h` : null,
    `${minutes}m`,
  ].filter(Boolean).join(' ');
};

const formatDate = (value) => {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return '—';
  }
};

const Card = ({ children, style }) => (
  <Box
    variant="container"
    boxShadow="card"
    p="xl"
    style={{ borderRadius: 10, ...style }}
  >
    {children}
  </Box>
);

const StatCard = ({ label, value, hint, icon, href }) => (
  <Card style={{ minHeight: 124, display: 'flex', flexDirection: 'column' }}>
    <Box style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <Text
        color="grey60"
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: '0.07em',
          textTransform: 'uppercase',
        }}
      >
        {label}
      </Text>
      {icon ? <Icon icon={icon} size={20} color="primary100" /> : null}
    </Box>
    <H2 style={{ margin: '10px 0 0', fontSize: 30, lineHeight: 1 }}>{value}</H2>
    {hint ? (
      <Text color="grey60" style={{ marginTop: 6, fontSize: 12 }}>
        {hint}
      </Text>
    ) : null}
    {href ? (
      <a
        href={href}
        style={{
          marginTop: 10,
          alignSelf: 'flex-start',
          color: '#4f46e5',
          fontSize: 12,
          fontWeight: 600,
          textDecoration: 'none',
        }}
      >
        Open →
      </a>
    ) : null}
  </Card>
);

const Dashboard = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const rootPath = useMemo(getRootPath, []);

  useEffect(() => {
    let cancelled = false;

    fetch(`${rootPath}/api/dashboard`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Dashboard request failed (${response.status})`);
        }
        return response.json();
      })
      .then((payload) => {
        if (!cancelled) setData(payload);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || 'Could not load dashboard data');
      });

    return () => {
      cancelled = true;
    };
  }, [rootPath]);

  if (error) {
    return (
      <Box p="xl">
        <H2>Dashboard unavailable</H2>
        <Text color="grey60" style={{ marginTop: 8 }}>{error}</Text>
        <Button
          as="a"
          href={resourceUrl('User')}
          variant="contained"
          style={{ marginTop: 16 }}
        >
          Open users
        </Button>
      </Box>
    );
  }

  if (!data) {
    return (
      <Box p="xxl" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 240 }}>
        <Loader />
      </Box>
    );
  }

  const stats = data.stats || {};
  const recentUsers = data.recentUsers || [];
  const recentActivity = data.recentActivity || [];
  const system = data.system || {};
  const failedProvisioningRooms = data.failedProvisioningRooms || [];
  const sharedAccountGuard = data.sharedAccountGuard || {};

  const statCards = [
    { label: 'Users', value: stats.users ?? 0, hint: 'Registered accounts', icon: 'Users', href: resourceUrl('User') },
    { label: 'Apartments', value: stats.apartments ?? 0, hint: 'Managed properties', icon: 'Home', href: resourceUrl('Apartment') },
    { label: 'Rooms', value: stats.rooms ?? 0, hint: 'Rooms in properties', icon: 'Grid', href: resourceUrl('Room') },
    {
      label: 'Devices',
      value: stats.devices ?? 0,
      hint: `${stats.onlineDevices ?? 0} online`,
      icon: 'Cpu',
      href: resourceUrl('Device'),
    },
    { label: 'Tasks', value: stats.tasks ?? 0, hint: 'Automation tasks', icon: 'Clock', href: resourceUrl('Task') },
    {
      label: 'Subscriptions',
      value: stats.subscriptions ?? 0,
      hint: `${stats.activeSubscriptions ?? 0} active`,
      icon: 'Calendar',
      href: resourceUrl('Subscription'),
    },
    {
      label: 'Failed MQTT',
      value: stats.failedProvisioningRooms ?? failedProvisioningRooms.length,
      hint: 'Rooms refused provisioning',
      icon: 'AlertTriangle',
      href: resourceUrl('Room'),
    },
    {
      label: 'Shared refused',
      value: stats.sharedAccountRefusedTotal ?? sharedAccountGuard.sharedAccountRefusedTotal ?? 0,
      hint: 'Defence-in-depth guard',
      icon: 'Shield',
    },
  ];

  return (
    <Box p="xl" style={{ width: '100%', maxWidth: 1280, margin: '0 auto', boxSizing: 'border-box' }}>
      <Box style={{ marginBottom: 24 }}>
        <Text
          color="primary100"
          style={{
            fontSize: 11,
            fontWeight: 800,
            letterSpacing: '0.14em',
            textTransform: 'uppercase',
          }}
        >
          Contech IoT
        </Text>
        <H2 style={{ margin: '4px 0 0' }}>Platform dashboard</H2>
        <Text color="grey60" style={{ marginTop: 6 }}>
          Live overview of users, smart-home devices, automation tasks, and subscriptions.
        </Text>
      </Box>

      <Box
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: 16,
          marginBottom: 20,
        }}
      >
        {statCards.map((card) => (
          <StatCard key={card.label} {...card} />
        ))}
      </Box>

      <Box
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
          gap: 16,
        }}
      >
        <Card>
          <Box style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <H3 style={{ margin: 0 }}>Recent users</H3>
            <a href={resourceUrl('User')} style={{ color: '#4f46e5', fontSize: 12, fontWeight: 600, textDecoration: 'none' }}>
              View all
            </a>
          </Box>
          {recentUsers.length === 0 ? (
            <Text color="grey60">No users found.</Text>
          ) : (
            recentUsers.map((user) => (
              <Box
                key={String(user._id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 0',
                  borderBottom: '1px solid #eef0f3',
                }}
              >
                <Box style={{ minWidth: 0 }}>
                  <Text style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {user.name || user.email || 'Unnamed user'}
                  </Text>
                  <Text color="grey60" style={{ fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {user.email || 'No email'}
                  </Text>
                </Box>
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    color: user.active === false ? '#b45309' : '#047857',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {user.active === false ? 'Inactive' : (user.role || 'user')}
                </Text>
              </Box>
            ))
          )}
        </Card>

        <Card>
          <Box style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <H3 style={{ margin: 0 }}>Recent activity</H3>
            <a href={resourceUrl('AdminActivityLog')} style={{ color: '#4f46e5', fontSize: 12, fontWeight: 600, textDecoration: 'none' }}>
              View log
            </a>
          </Box>
          {recentActivity.length === 0 ? (
            <Text color="grey60">No admin activity recorded yet.</Text>
          ) : (
            recentActivity.map((entry) => (
              <Box
                key={String(entry._id)}
                style={{ padding: '10px 0', borderBottom: '1px solid #eef0f3' }}
              >
                <Text style={{ fontWeight: 600 }}>{entry.action}</Text>
                <Text color="grey60" style={{ fontSize: 12 }}>
                  {entry.admin && (entry.admin.name || entry.admin.email)
                    ? `${entry.admin.name || entry.admin.email} · `
                    : ''}
                  {formatDate(entry.timestamp)}
                </Text>
              </Box>
            ))
          )}
        </Card>

        <Card>
          <H3 style={{ marginTop: 0 }}>MQTT provisioning failures</H3>
          <Text color="grey60" style={{ fontSize: 12, marginBottom: 10 }}>
            Rooms refused per-board credentials are kept out of the command path until reprovisioned.
          </Text>
          {failedProvisioningRooms.length === 0 ? (
            <Text color="grey60">No failed provisions.</Text>
          ) : (
            failedProvisioningRooms.map((room) => (
              <Box key={String(room._id)} style={{ padding: '10px 0', borderBottom: '1px solid #eef0f3' }}>
                <Text style={{ fontWeight: 600 }}>
                  {room.name} <span style={{ color: '#b91c1c', fontSize: 11 }}>FAILED</span>
                </Text>
                <Text color="grey60" style={{ fontSize: 12 }}>
                  {room.apartment && room.apartment.name ? `${room.apartment.name} · ` : ''}
                  {room.mqttUsername || room._id}
                </Text>
                {room.error ? (
                  <Text color="grey60" style={{ fontSize: 11, marginTop: 2, wordBreak: 'break-word' }}>
                    {room.error}
                  </Text>
                ) : null}
              </Box>
            ))
          )}
        </Card>

        <Card>
          <H3 style={{ marginTop: 0 }}>Shared-account guard</H3>
          <Box style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Text color="grey60" style={{ fontSize: 12 }}>Refusals (persisted)</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>
              {sharedAccountGuard.sharedAccountRefusedTotal ?? 0}
            </Text>
            <Text color="grey60" style={{ fontSize: 12 }}>Last refusal</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>
              {formatDate(sharedAccountGuard.lastSharedUseAt)}
            </Text>
            <Text color="grey60" style={{ fontSize: 12 }}>Last room</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>
              {sharedAccountGuard.lastRefusedRoomId || '—'}
            </Text>
          </Box>
          <Text color="grey60" style={{ fontSize: 11, marginTop: 12 }}>
            Defence in depth only. Broker-level isolation comes from disabling the shared client
            after the API has switched to its own identity.
          </Text>
        </Card>

        <Card>
          <H3 style={{ marginTop: 0 }}>System</H3>
          <Box style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <Text color="grey60" style={{ fontSize: 12 }}>Node.js</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>{system.node || '—'}</Text>
            <Text color="grey60" style={{ fontSize: 12 }}>API uptime</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>{formatUptime(system.uptimeSeconds)}</Text>
            <Text color="grey60" style={{ fontSize: 12 }}>Memory (RSS)</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>{system.memoryMB ? `${system.memoryMB} MB` : '—'}</Text>
            <Text color="grey60" style={{ fontSize: 12 }}>MongoDB</Text>
            <Text style={{ fontSize: 12, textAlign: 'right' }}>{system.mongo || '—'}</Text>
          </Box>
          <Text color="grey60" style={{ fontSize: 11, marginTop: 14 }}>
            Snapshot generated {formatDate(data.generatedAt)}
          </Text>
        </Card>
      </Box>

      <Box style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 20 }}>
        <Button as="a" href={resourceUrl('Device')} variant="contained">Manage devices</Button>
        <Button as="a" href={resourceUrl('Task')} variant="contained">Automation tasks</Button>
        <Button as="a" href={resourceUrl('Subscription')} variant="contained">Subscriptions</Button>
        <Button as="a" href={resourceUrl('AdminActivityLog')} variant="contained">Activity log</Button>
      </Box>
    </Box>
  );
};

export default Dashboard;
