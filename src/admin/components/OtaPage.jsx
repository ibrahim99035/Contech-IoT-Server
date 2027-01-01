import React, { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  H2,
  H3,
  Input,
  Label,
  Loader,
  Text,
  TextArea,
} from '@adminjs/design-system';

const getRootPath = () => (
  (typeof window !== 'undefined'
    && window.REDUX_STATE
    && window.REDUX_STATE.paths
    && window.REDUX_STATE.paths.rootPath)
  || '/admin'
);

const formatDate = (value) => {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return '—';
  }
};

const formatBytes = (value) => {
  const bytes = Number(value);
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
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

const EmptyText = ({ children }) => (
  <Text color="grey60" style={{ fontSize: 12 }}>{children}</Text>
);

const Row = ({ children }) => (
  <Box style={{ padding: '10px 0', borderBottom: '1px solid #eef0f3' }}>
    {children}
  </Box>
);

const LabelBlock = ({ htmlFor, children }) => (
  <Label htmlFor={htmlFor} style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
    {children}
  </Label>
);

const cellStyle = { padding: '10px 8px', verticalAlign: 'top', textAlign: 'left' };

async function apiRequest(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });

  if (response.redirected && response.url && typeof window !== 'undefined') {
    try {
      const redirectedPath = new URL(response.url).pathname;
      if (redirectedPath.endsWith('/login')) {
        window.location.assign(response.url);
        throw new Error('Session expired');
      }
    } catch (error) {
      if (error && error.message === 'Session expired') throw error;
    }
  }

  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Unexpected response (${response.status})`);
  }

  if (!response.ok || payload.success === false) {
    throw new Error(payload.message || `Request failed (${response.status})`);
  }
  return payload;
}

const OtaPage = () => {
  const rootPath = useMemo(getRootPath, []);
  const apiUrl = `${rootPath}/api/pages/ota`;

  const [releases, setReleases] = useState([]);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [uploadFiles, setUploadFiles] = useState({ bin: null, manifest: null, json: null });
  const [uploadResetKey, setUploadResetKey] = useState(0);
  const [uploading, setUploading] = useState(false);

  const [roomIdsInput, setRoomIdsInput] = useState('');
  const [triggering, setTriggering] = useState(false);

  const [deletingId, setDeletingId] = useState(null);
  const [rollbackRoomId, setRollbackRoomId] = useState('');
  const [rollbackReleaseId, setRollbackReleaseId] = useState('');
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [replaceReleaseId, setReplaceReleaseId] = useState('');
  const [replaceManifestFile, setReplaceManifestFile] = useState(null);
  const [replaceResetKey, setReplaceResetKey] = useState(0);
  const [replacing, setReplacing] = useState(false);

  const [statusRoomId, setStatusRoomId] = useState('');
  const [loadingStatus, setLoadingStatus] = useState(false);

  const loadOverview = async (showLoader) => {
    if (showLoader) setLoading(true);
    else setRefreshing(true);
    try {
      const payload = await apiRequest(apiUrl);
      const data = payload.data || {};
      setReleases(Array.isArray(data.releases) ? data.releases : []);
      setStatus(data.status || null);
    } catch (err) {
      setError(err.message || 'Could not load OTA data');
    } finally {
      if (showLoader) setLoading(false);
      else setRefreshing(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const payload = await apiRequest(apiUrl);
        if (cancelled) return;
        const data = payload.data || {};
        setReleases(Array.isArray(data.releases) ? data.releases : []);
        setStatus(data.status || null);
      } catch (err) {
        if (!cancelled) setError(err.message || 'Could not load OTA data');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiUrl]);

  const handleFileChange = (field) => (event) => {
    const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
    setUploadFiles((current) => ({ ...current, [field]: file }));
  };

  const handleUpload = async () => {
    if (!uploadFiles.bin || !uploadFiles.manifest || !uploadFiles.json) {
      setError('Select the .bin, .manifest, and .json files for the release.');
      return;
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('action', 'upload');
      form.append('bin', uploadFiles.bin, uploadFiles.bin.name);
      form.append('manifest', uploadFiles.manifest, uploadFiles.manifest.name);
      form.append('json', uploadFiles.json, uploadFiles.json.name);
      const payload = await apiRequest(apiUrl, { method: 'POST', body: form });
      const release = payload.data || {};
      setNotice(`Uploaded ${release.name || 'release'} ${release.version} (slot ${release.slot}).`);
      setUploadFiles({ bin: null, manifest: null, json: null });
      setUploadResetKey((key) => key + 1);
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const handleTrigger = async () => {
    if (!roomIdsInput.trim()) {
      setError('Enter at least one room ID.');
      return;
    }
    setTriggering(true);
    setError(null);
    setNotice(null);
    try {
      const params = new URLSearchParams();
      params.set('action', 'trigger');
      params.set('roomIds', roomIdsInput);
      const payload = await apiRequest(apiUrl, { method: 'POST', body: params });
      const results = (payload.data && payload.data.results) || [];
      setNotice(
        results.length === 0
          ? 'No rooms triggered.'
          : `Trigger results: ${results.map((entry) => `${entry.roomId}=${entry.status}`).join(', ')}`
      );
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Trigger failed');
    } finally {
      setTriggering(false);
    }
  };

  const handleDelete = async (release) => {
    if (typeof window !== 'undefined'
      && !window.confirm(`Delete OTA release ${release.version} (slot ${release.slot})?`)) {
      return;
    }
    setDeletingId(release.id);
    setError(null);
    setNotice(null);
    try {
      const params = new URLSearchParams();
      params.set('action', 'delete');
      params.set('id', release.id);
      const payload = await apiRequest(apiUrl, { method: 'POST', body: params });
      setNotice(payload.message || `Deleted release ${release.version}.`);
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Delete failed');
    } finally {
      setDeletingId(null);
    }
  };

  const postAction = async (fields) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    return apiRequest(apiUrl, { method: 'POST', body: params });
  };

  const handleSetRollbackTarget = async () => {
    if (!rollbackRoomId.trim() || !rollbackReleaseId.trim()) {
      setError('Enter both a room ID and a release ID to pin a rollback target.');
      return;
    }
    setRollbackBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payload = await postAction({
        action: 'set-rollback-target',
        roomId: rollbackRoomId.trim(),
        releaseId: rollbackReleaseId.trim()
      });
      const release = payload.data && payload.data.release;
      setNotice(
        `Pinned ${release ? `${release.version} (slot ${release.slot})` : 'release'} as rollback target for ${rollbackRoomId.trim()}.`
      );
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Could not pin rollback target');
    } finally {
      setRollbackBusy(false);
    }
  };

  const handleClearRollbackTarget = async () => {
    if (!rollbackRoomId.trim()) {
      setError('Enter a room ID to clear its rollback target.');
      return;
    }
    setRollbackBusy(true);
    setError(null);
    setNotice(null);
    try {
      await postAction({ action: 'clear-rollback-target', roomId: rollbackRoomId.trim() });
      setNotice(`Cleared rollback target for ${rollbackRoomId.trim()}.`);
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Could not clear rollback target');
    } finally {
      setRollbackBusy(false);
    }
  };

  const handleReplaceManifest = async () => {
    if (!replaceReleaseId.trim() || !replaceManifestFile) {
      setError('Select a release ID and the replacement signed .manifest file.');
      return;
    }
    setReplacing(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('action', 'replace-manifest');
      form.append('id', replaceReleaseId.trim());
      form.append('manifest', replaceManifestFile, replaceManifestFile.name);
      const payload = await apiRequest(apiUrl, { method: 'POST', body: form });
      const release = payload.data || {};
      setNotice(`Replaced signed manifest for ${release.version || 'release'} (slot ${release.slot || '?'}).`);
      setReplaceManifestFile(null);
      setReplaceResetKey((key) => key + 1);
      await loadOverview(false);
    } catch (err) {
      setError(err.message || 'Could not replace manifest');
    } finally {
      setReplacing(false);
    }
  };

  const handleLoadStatus = async () => {
    setLoadingStatus(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set('action', 'status');
      if (statusRoomId.trim()) params.set('roomId', statusRoomId.trim());
      const payload = await apiRequest(`${apiUrl}?${params.toString()}`);
      setStatus(payload.data || null);
    } catch (err) {
      setError(err.message || 'Could not load OTA status');
    } finally {
      setLoadingStatus(false);
    }
  };

  if (loading) {
    return (
      <Box p="xxl" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 240 }}>
        <Loader />
      </Box>
    );
  }

  const sessions = (status && status.sessions) || [];
  const pendingTriggers = (status && status.pendingTriggers) || [];
  const recentTriggers = (status && status.recentTriggers) || [];
  const observations = (status && status.observations) || [];
  const limits = (status && status.limits) || {};
  const environmentKey = (status && status.environmentKey) || null;
  const rollbackTargets = (status && status.rollbackTargets) || [];
  const alerts = (status && status.alerts) || [];
  const uploadReady = Boolean(uploadFiles.bin && uploadFiles.manifest && uploadFiles.json);

  return (
    <Box p="xl" style={{ width: '100%', maxWidth: 1320, margin: '0 auto', boxSizing: 'border-box' }}>
      <Box style={{ marginBottom: 20, display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
        <Box>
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
          <H2 style={{ margin: '4px 0 0' }}>OTA firmware</H2>
          <Text color="grey60" style={{ marginTop: 6 }}>
            Upload signed releases, trigger board checks, review delivery sessions and completion status.
          </Text>
        </Box>
        <Button
          type="button"
          variant="outlined"
          disabled={refreshing}
          onClick={() => {
            setError(null);
            setNotice(null);
            loadOverview(false);
          }}
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Box>

      {error ? (
        <Box
          style={{
            marginBottom: 16,
            padding: '10px 14px',
            borderRadius: 8,
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            fontSize: 13,
          }}
        >
          {error}
        </Box>
      ) : null}
      {notice ? (
        <Box
          style={{
            marginBottom: 16,
            padding: '10px 14px',
            borderRadius: 8,
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#065f46',
            fontSize: 13,
          }}
        >
          {notice}
        </Box>
      ) : null}

      {alerts.length > 0 ? (
        <Box
          style={{
            marginBottom: 16,
            padding: '10px 14px',
            borderRadius: 8,
            background: '#fff7ed',
            border: '1px solid #fed7aa',
            color: '#9a3412',
            fontSize: 12,
          }}
        >
          <Text style={{ fontWeight: 700, marginBottom: 4 }}>OTA alerts ({alerts.length})</Text>
          {alerts.map((alert, index) => (
            <Text key={alert.id || alert.code || index} style={{ fontSize: 12, display: 'block' }}>
              {(alert.severity ? `[${String(alert.severity).toUpperCase()}] ` : '')}
              {alert.code ? `${alert.code}: ` : ''}{alert.message || 'Review OTA storage state.'}
              {alert.at ? ` · ${formatDate(alert.at)}` : ''}
            </Text>
          ))}
        </Box>
      ) : null}

      <Box
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: 16,
          marginBottom: 16,
        }}
      >
        <Card>
          <H3 style={{ marginTop: 0 }}>Upload release</H3>
          <Text color="grey60" style={{ fontSize: 12, marginBottom: 12 }}>
            Provide the firmware image (.bin), signed manifest (.manifest), and metadata (.json)
            sharing one base name. Image limit is {limits.maxImageSize || 520192} bytes.
            The manifest key_id must equal the environment key:{' '}
            <strong>{environmentKey && environmentKey.configured
              ? environmentKey.key_id
              : 'not configured (uploads refused)'}</strong>.
          </Text>
          <div key={uploadResetKey}>
            <Box mb="default">
              <LabelBlock htmlFor="ota-bin">Firmware image (.bin)</LabelBlock>
              <Input
                id="ota-bin"
                type="file"
                accept=".bin"
                width={1}
                onChange={handleFileChange('bin')}
              />
            </Box>
            <Box mb="default">
              <LabelBlock htmlFor="ota-manifest">Signed manifest (.manifest)</LabelBlock>
              <Input
                id="ota-manifest"
                type="file"
                accept=".manifest"
                width={1}
                onChange={handleFileChange('manifest')}
              />
            </Box>
            <Box mb="lg">
              <LabelBlock htmlFor="ota-json">Release metadata (.json)</LabelBlock>
              <Input
                id="ota-json"
                type="file"
                accept=".json"
                width={1}
                onChange={handleFileChange('json')}
              />
            </Box>
          </div>
          <Button
            type="button"
            variant="contained"
            disabled={uploading || !uploadReady}
            onClick={handleUpload}
          >
            {uploading ? 'Uploading…' : 'Upload release'}
          </Button>
        </Card>

        <Card>
          <H3 style={{ marginTop: 0 }}>Trigger update check</H3>
          <Text color="grey60" style={{ fontSize: 12, marginBottom: 12 }}>
            Enter one or more room ObjectIds separated by commas or new lines. Offline boards
            keep a single pending trigger until their next diag message.
          </Text>
          <LabelBlock htmlFor="ota-room-ids">Room ID(s)</LabelBlock>
          <TextArea
            id="ota-room-ids"
            rows={4}
            width={1}
            value={roomIdsInput}
            placeholder="650000000000000000000003"
            onChange={(event) => setRoomIdsInput(event.target.value)}
            style={{ marginBottom: 12, fontFamily: 'monospace', fontSize: 12 }}
          />
          <Button
            type="button"
            variant="contained"
            disabled={triggering || !roomIdsInput.trim()}
            onClick={handleTrigger}
          >
            {triggering ? 'Triggering…' : 'Trigger OTA check'}
          </Button>
        </Card>
      </Box>

      <Card style={{ marginBottom: 16 }}>
        <H3 style={{ marginTop: 0 }}>Rollback target and replacement manifest</H3>
        <Text color="grey60" style={{ fontSize: 12, marginBottom: 12 }}>
          A board is only downgraded with a manifest that was signed with allow_downgrade by the offline
          signing key. Pinning a rollback target never modifies signed bytes; upload a replacement manifest
          signed with that flag, then pin the release to one room.
        </Text>
        <Box
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            gap: 16,
          }}
        >
          <Box>
            <LabelBlock htmlFor="ota-rollback-room">Room ID</LabelBlock>
            <Input
              id="ota-rollback-room"
              width={1}
              value={rollbackRoomId}
              onChange={(event) => setRollbackRoomId(event.target.value)}
              style={{ fontSize: 12, marginBottom: 8 }}
            />
            <LabelBlock htmlFor="ota-rollback-release">Retained release ID</LabelBlock>
            <Input
              id="ota-rollback-release"
              width={1}
              value={rollbackReleaseId}
              onChange={(event) => setRollbackReleaseId(event.target.value)}
              style={{ fontSize: 12, marginBottom: 10 }}
            />
            <Box style={{ display: 'flex', gap: 8 }}>
              <Button
                type="button"
                variant="contained"
                disabled={rollbackBusy || !rollbackRoomId.trim() || !rollbackReleaseId.trim()}
                onClick={handleSetRollbackTarget}
              >
                {rollbackBusy ? 'Saving…' : 'Pin rollback target'}
              </Button>
              <Button
                type="button"
                variant="outlined"
                disabled={rollbackBusy || !rollbackRoomId.trim()}
                onClick={handleClearRollbackTarget}
              >
                Clear target
              </Button>
            </Box>
          </Box>
          <Box>
            <LabelBlock htmlFor="ota-replace-release">Release ID</LabelBlock>
            <Input
              id="ota-replace-release"
              width={1}
              value={replaceReleaseId}
              onChange={(event) => setReplaceReleaseId(event.target.value)}
              style={{ fontSize: 12, marginBottom: 8 }}
            />
            <Box key={replaceResetKey}>
              <LabelBlock htmlFor="ota-replace-manifest">Replacement signed manifest (.manifest)</LabelBlock>
              <Input
                id="ota-replace-manifest"
                type="file"
                accept=".manifest"
                width={1}
                onChange={(event) => {
                  const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
                  setReplaceManifestFile(file);
                }}
                style={{ marginBottom: 10 }}
              />
            </Box>
            <Button
              type="button"
              variant="contained"
              disabled={replacing || !replaceReleaseId.trim() || !replaceManifestFile}
              onClick={handleReplaceManifest}
            >
              {replacing ? 'Replacing…' : 'Replace signed manifest'}
            </Button>
          </Box>
        </Box>
        {rollbackTargets.length > 0 ? (
          <Box mt="lg">
            <Text style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              Active rollback targets ({rollbackTargets.length})
            </Text>
            {rollbackTargets.map((target) => (
              <Text key={target.roomId} color="grey60" style={{ fontSize: 11, display: 'block' }}>
                room {target.roomId} → release {target.releaseId} · hw {target.hw_rev} slot {target.slot}
                {' '}· pinned {formatDate(target.setAt)}
              </Text>
            ))}
          </Box>
        ) : null}
      </Card>

      <Card style={{ marginBottom: 16 }}>
        <Box style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
          <H3 style={{ margin: 0 }}>Releases</H3>
          <Text color="grey60" style={{ fontSize: 12 }}>
            {releases.length} release{releases.length === 1 ? '' : 's'}
          </Text>
        </Box>
        {releases.length === 0 ? (
          <EmptyText>No OTA releases uploaded yet.</EmptyText>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ color: '#6b7280' }}>
                  <th style={cellStyle}>Slot</th>
                  <th style={cellStyle}>Version</th>
                  <th style={cellStyle}>HW rev</th>
                  <th style={cellStyle}>Size</th>
                  <th style={cellStyle}>Key ID</th>
                  <th style={cellStyle}>Signed downgrade</th>
                  <th style={cellStyle}>Name</th>
                  <th style={cellStyle}>SHA-256</th>
                  <th style={cellStyle}>Created</th>
                  <th style={{ ...cellStyle, textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {releases.map((release) => (
                  <tr key={release.id} style={{ borderTop: '1px solid #eef0f3' }}>
                    <td style={cellStyle}>
                      <Badge variant={release.slot === 'A' ? 'primary' : 'info'}>{release.slot}</Badge>
                    </td>
                    <td style={{ ...cellStyle, fontWeight: 600 }}>{release.version}</td>
                    <td style={cellStyle}>{release.hw_rev}</td>
                    <td style={cellStyle}>{formatBytes(release.size)}</td>
                    <td style={{ ...cellStyle, fontFamily: 'monospace' }}>
                      {release.key_id || '—'}
                      {' '}
                      <Badge variant={release.matches_environment_key ? 'success' : 'danger'}>
                        {release.matches_environment_key ? 'env match' : 'env mismatch'}
                      </Badge>
                      {release.manifest_replaced_at ? (
                        <div style={{ fontSize: 11, color: '#6b7280' }}>
                          replaced {formatDate(release.manifest_replaced_at)}
                        </div>
                      ) : null}
                    </td>
                    <td style={cellStyle}>
                      <Badge variant={release.allow_downgrade ? 'secondary' : 'default'}>
                        {release.allow_downgrade ? 'allow_downgrade' : 'no downgrade'}
                      </Badge>
                    </td>
                    <td style={cellStyle}>{release.name || '—'}</td>
                    <td style={{ ...cellStyle, fontFamily: 'monospace' }}>
                      <span title={release.sha256}>{String(release.sha256 || '').slice(0, 16)}…</span>
                    </td>
                    <td style={cellStyle}>{formatDate(release.createdAt)}</td>
                    <td style={{ ...cellStyle, textAlign: 'right' }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="text"
                        color="danger"
                        disabled={deletingId === release.id}
                        onClick={() => handleDelete(release)}
                      >
                        {deletingId === release.id ? 'Deleting…' : 'Delete'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <Box style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
          <H3 style={{ margin: 0 }}>Delivery status</H3>
          <Box style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
            <Box>
              <LabelBlock htmlFor="ota-status-room">Filter by room ID</LabelBlock>
              <Input
                id="ota-status-room"
                width={280}
                value={statusRoomId}
                placeholder="Optional room ObjectId"
                onChange={(event) => setStatusRoomId(event.target.value)}
                style={{ fontSize: 12 }}
              />
            </Box>
            <Button
              type="button"
              variant="contained"
              disabled={loadingStatus}
              onClick={handleLoadStatus}
            >
              {loadingStatus ? 'Loading…' : 'Load status'}
            </Button>
          </Box>
        </Box>

        {status ? (
          <>
            <Text color="grey60" style={{ fontSize: 11, marginBottom: 14 }}>
              Generated {formatDate(status.generatedAt)}
              {status.roomId ? ` · filtered to room ${status.roomId}` : ''}
              {limits.maxImageSize
                ? ` · max image ${limits.maxImageSize} B · chunk ${limits.maxChunkBytes} B`
                : ''}
            </Text>

            <Box
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
                gap: 16,
              }}
            >
              <Box>
                <H3 style={{ marginTop: 0, fontSize: 15 }}>Active sessions ({sessions.length})</H3>
                {sessions.length === 0 ? (
                  <EmptyText>No active OTA sessions.</EmptyText>
                ) : sessions.map((session) => (
                  <Row key={session.id}>
                    <Text style={{ fontSize: 12, fontWeight: 600 }}>
                      {session.roomId} · {session.version} · slot {session.slot}
                    </Text>
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      {formatBytes(session.bytesServed)} / {formatBytes(session.size)} served
                      {session.fullyServed ? ' · fully served' : ''}
                      {' · '}last activity {formatDate(session.lastActivityAt)}
                    </Text>
                  </Row>
                ))}
              </Box>

              <Box>
                <H3 style={{ marginTop: 0, fontSize: 15 }}>Pending triggers ({pendingTriggers.length})</H3>
                {pendingTriggers.length === 0 ? (
                  <EmptyText>No pending triggers.</EmptyText>
                ) : pendingTriggers.map((pending) => (
                  <Row key={pending.triggerId}>
                    <Text style={{ fontSize: 12, fontWeight: 600 }}>
                      {pending.roomId} · {pending.boardId}
                    </Text>
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      {pending.triggerId} · created {formatDate(pending.createdAt)}
                      {pending.expiresAt ? ` · expires ${formatDate(pending.expiresAt)}` : ''}
                    </Text>
                  </Row>
                ))}
                <H3 style={{ marginTop: 16, fontSize: 15 }}>Recent triggers ({recentTriggers.length})</H3>
                {recentTriggers.length === 0 ? (
                  <EmptyText>No recent triggers.</EmptyText>
                ) : recentTriggers.map((recent) => (
                  <Row key={`${recent.roomId}:${recent.triggerId}`}>
                    <Text style={{ fontSize: 12, fontWeight: 600 }}>
                      {recent.roomId} · {recent.online ? 'online' : 'offline'}
                    </Text>
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      {recent.triggerId} · {formatDate(recent.at)}
                    </Text>
                  </Row>
                ))}
              </Box>
            </Box>

            <Box mt="lg">
              <H3 style={{ marginTop: 0, fontSize: 15 }}>Board observations ({observations.length})</H3>
              {observations.length === 0 ? (
                <EmptyText>No OTA request or diag observations yet.</EmptyText>
              ) : observations.map((observation) => (
                <Row key={observation.roomId}>
                  <Box style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <Text style={{ fontSize: 12, fontWeight: 600 }}>{observation.roomId}</Text>
                    <Badge variant={observation.online ? 'success' : 'default'}>
                      {observation.online ? 'online' : 'offline'}
                    </Badge>
                  </Box>
                  {observation.lastDiag ? (
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      diag: fw {observation.lastDiag.fw || '—'} · slot {observation.lastDiag.slot || '—'}
                      {' · '}received {formatDate(observation.lastDiag.receivedAt)}
                    </Text>
                  ) : null}
                  {observation.lastSkip ? (
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      skipped: {observation.lastSkip.reason} · release {observation.lastSkip.release_version}
                      {' '}vs running {observation.lastSkip.running_version}
                    </Text>
                  ) : null}
                  {observation.lastServed ? (
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      served: {observation.lastServed.version} slot {observation.lastServed.slot}
                      {' · '}{formatBytes(observation.lastServed.bytesServed)} / {formatBytes(observation.lastServed.size)}
                      {observation.lastServed.completed
                        ? ` · completed ${formatDate(observation.lastServed.completedAt)}`
                        : ''}
                    </Text>
                  ) : null}
                  {observation.lastTrigger ? (
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      trigger: {observation.lastTrigger.triggerId} ({observation.lastTrigger.source || 'admin'})
                      {observation.lastTrigger.pending ? ' · pending' : ''}
                      {observation.lastTrigger.status === 'mqtt_unavailable'
                        ? ' · mqtt unavailable'
                        : ''}
                      {' · '}{formatDate(observation.lastTrigger.at)}
                    </Text>
                  ) : null}
                  {observation.lastRefusal ? (
                    <Text style={{ fontSize: 11, color: '#b45309' }}>
                      refusal: {observation.lastRefusal.classification}
                      {observation.lastRefusal.triggerId ? ` · trigger ${observation.lastRefusal.triggerId}` : ''}
                      {observation.lastRefusal.detectedAt ? ` · ${formatDate(observation.lastRefusal.detectedAt)}` : ''}
                    </Text>
                  ) : null}
                  {observation.lastDeadSessionRecovery ? (
                    <Text color="grey60" style={{ fontSize: 11 }}>
                      pending trigger returned after new auth: {observation.lastDeadSessionRecovery.triggerId}
                      {' '}· {formatDate(observation.lastDeadSessionRecovery.returnedAt)}
                    </Text>
                  ) : null}
                  {observation.lastError ? (
                    <Text style={{ fontSize: 11, color: '#b91c1c' }}>
                      error: {observation.lastError.code} — {observation.lastError.message}
                    </Text>
                  ) : null}
                </Row>
              ))}
            </Box>
          </>
        ) : (
          <EmptyText>No status available.</EmptyText>
        )}
      </Card>
    </Box>
  );
};

export default OtaPage;
