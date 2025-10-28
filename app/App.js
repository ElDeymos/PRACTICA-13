// App.js — Expo + React Native minimal app
// Features: list w/ infinite scroll + pull-to-refresh, detail, client search, optimistic create/edit/delete
// offline cache (AsyncStorage), basic sync queue, LWW conflict handling, status banners, GitHub Issues as posts
// NOTE: Writes to GitHub require a token. Without it, writes stay queued as "pendiente".

import Ionicons from "@expo/vector-icons/Ionicons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { useEffect, useMemo, useRef, useState } from "react";
import {
    Alert,
    FlatList,
    Modal,
    RefreshControl,
    SafeAreaView,
    ScrollView,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from "react-native";

// --- CONFIG ---
const OWNER = "vercel"; // cámbialo si quieres
const REPO = "next.js"; // cámbialo si quieres
const PER_PAGE = 15;
const GITHUB_TOKEN = ""; // opcional: coloca aquí tu token para sincronizar cambios

const AKEY_POSTS = "@posts_cache_v1";
const AKEY_QUEUE = "@sync_queue_v1";

const theme = {
  bg: "#0b1020",
  card: "#141b34",
  text: "#e8ecff",
  sub: "#afbbff",
  tint: "#7aa2ff",
  danger: "#ff6b6b",
  ok: "#3ddc97",
  warn: "#ffd166",
  border: "#1e2749",
};

const api = async (path, method = "GET", body) => {
  const headers = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "expo-rn-posts",
  };
  if (GITHUB_TOKEN) headers["Authorization"] = `Bearer ${GITHUB_TOKEN}`;
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} ${res.status}`);
  return res.json();
};

const mapIssueToPost = (it) => ({
  id: it.id,
  number: it.number,
  title: it.title,
  content: it.body || "",
  author: it.user?.login || "desconocido",
  date: it.created_at,
  updatedAt: it.updated_at,
  status: "sincronizado",
});

export default function App() {
  const [posts, setPosts] = useState([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [isOnline, setOnline] = useState(true);
  const [selected, setSelected] = useState(null);
  const [qTitle, setQTitle] = useState("");
  const [qAuthor, setQAuthor] = useState("");
  const [editing, setEditing] = useState(null); // null | {id?, title, content}
  const syncingRef = useRef(false);

  // --- Effects: cache + net ---
  useEffect(() => {
    (async () => {
      const cached = await AsyncStorage.getItem(AKEY_POSTS);
      if (cached) setPosts(JSON.parse(cached));
      fetchFirstPage();
      const q = await AsyncStorage.getItem(AKEY_QUEUE);
      if (!q) await AsyncStorage.setItem(AKEY_QUEUE, JSON.stringify([]));
    })();
    const unsub = NetInfo.addEventListener((s) => setOnline(!!s.isConnected));
    return () => unsub();
  }, []);

  useEffect(() => {
    if (isOnline) trySync();
  }, [isOnline, posts]);

  const persistPosts = async (arr) => AsyncStorage.setItem(AKEY_POSTS, JSON.stringify(arr));
  const readQueue = async () => JSON.parse((await AsyncStorage.getItem(AKEY_QUEUE)) || "[]");
  const writeQueue = async (q) => AsyncStorage.setItem(AKEY_QUEUE, JSON.stringify(q));

  // --- Fetching ---
  const fetchFirstPage = async () => {
    setRefreshing(true);
    try {
      const data = await api(`/repos/${OWNER}/${REPO}/issues?state=open&per_page=${PER_PAGE}&page=1`);
      const mapped = data.filter((x) => !x.pull_request).map(mapIssueToPost);
      setPosts((prev) => {
        const keepPending = prev.filter((p) => p.status !== "sincronizado");
        const merged = dedupe([...keepPending, ...mapped]);
        persistPosts(merged);
        setPage(1);
        return merged;
      });
    } catch (e) {
      // fallback to cache only
    } finally {
      setRefreshing(false);
    }
  };

  const loadMore = async () => {
    if (loading) return;
    setLoading(true);
    try {
      const next = page + 1;
      const data = await api(`/repos/${OWNER}/${REPO}/issues?state=open&per_page=${PER_PAGE}&page=${next}`);
      const mapped = data.filter((x) => !x.pull_request).map(mapIssueToPost);
      setPosts((prev) => {
        const merged = dedupe([...prev, ...mapped]);
        persistPosts(merged);
        return merged;
      });
      setPage(next);
    } catch (e) {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  const dedupe = (arr) => {
    const seen = new Map();
    for (const p of arr) seen.set(p.id ?? p.tempId, { ...seen.get(p.id ?? p.tempId), ...p });
    return [...seen.values()].sort((a, b) => new Date(b.date) - new Date(a.date));
  };

  // --- Sync Queue (LWW) ---
  const trySync = async () => {
    if (!isOnline || syncingRef.current) return;
    const queue = await readQueue();
    if (!queue.length) return;
    if (!GITHUB_TOKEN) return; // sin token no intentamos escribir
    syncingRef.current = true;
    try {
      for (const op of queue) {
        // LWW: si remoto es más nuevo, aceptamos remoto y descartamos local
        if (op.type === "create") {
          const created = await api(`/repos/${OWNER}/${REPO}/issues`, "POST", { title: op.post.title, body: op.post.content });
          markSynced(op.localTempId, created);
        }
        if (op.type === "update") {
          const remote = await api(`/repos/${OWNER}/${REPO}/issues/${op.post.number}`);
          if (new Date(remote.updated_at) > new Date(op.baseUpdatedAt)) continue; // remoto ganó
          const updated = await api(`/repos/${OWNER}/${REPO}/issues/${op.post.number}`, "PATCH", { title: op.post.title, body: op.post.content });
          markSynced(op.post.id, updated);
        }
        if (op.type === "delete") {
          // GitHub no borra issues: las cerramos como "delete" simbólico
          await api(`/repos/${OWNER}/${REPO}/issues/${op.post.number}`, "PATCH", { state: "closed" });
          removeLocal(op.post.id);
        }
        await bumpQueue();
      }
    } catch (e) {
      // dejamos elementos en cola; la UI ya marca "pendiente"
    } finally {
      syncingRef.current = false;
    }
  };

  const bumpQueue = async () => {
    const q = await readQueue();
    q.shift();
    await writeQueue(q);
  };

  const markSynced = (localId, ghIssue) => {
    setPosts((prev) => {
      const mapped = mapIssueToPost(ghIssue);
      const out = prev.map((p) => (p.tempId === localId || p.id === localId ? { ...p, ...mapped, status: "sincronizado" } : p));
      persistPosts(out);
      return out;
    });
  };

  const removeLocal = (id) => {
    setPosts((prev) => {
      const out = prev.filter((p) => p.id !== id);
      persistPosts(out);
      return out;
    });
  };

  // --- CRUD optimista ---
  const enqueue = async (entry) => {
    const q = await readQueue();
    q.push(entry);
    await writeQueue(q);
  };

  const createLocal = async (title, content) => {
    const tempId = `local-${Date.now()}`;
    const post = {
      tempId,
      title,
      content,
      author: "yo",
      date: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "pendiente",
    };
    setPosts((prev) => {
      const out = [post, ...prev];
      persistPosts(out);
      return out;
    });
    await enqueue({ type: "create", post, localTempId: tempId });
    setEditing(null);
    trySync();
  };

  const updateLocal = async (item, fields) => {
    const baseUpdatedAt = item.updatedAt || item.date;
    const upd = { ...item, ...fields, updatedAt: new Date().toISOString(), status: "pendiente" };
    setPosts((prev) => {
      const out = prev.map((p) => (p.id === item.id || p.tempId === item.tempId ? upd : p));
      persistPosts(out);
      return out;
    });
    await enqueue({ type: "update", post: upd, baseUpdatedAt });
    setEditing(null);
    trySync();
  };

  const deleteLocal = async (item) => {
    // Optimista: lo quitamos ya
    setPosts((prev) => {
      const out = prev.filter((p) => p !== item);
      persistPosts(out);
      return out;
    });
    await enqueue({ type: "delete", post: item });
    setSelected(null);
    trySync();
  };

  // --- Search/Filter ---
  const visible = useMemo(() => {
    const t = qTitle.toLowerCase();
    const a = qAuthor.toLowerCase();
    return posts.filter((p) => (!t || p.title?.toLowerCase().includes(t)) && (!a || p.author?.toLowerCase().includes(a)));
  }, [posts, qTitle, qAuthor]);

  // --- UI atoms ---
  const Chip = ({ color, icon, text }) => (
    <View style={{ flexDirection: "row", gap: 6, backgroundColor: theme.card, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: theme.border, alignItems: "center" }}>
      <Ionicons name={icon} size={14} color={color} />
      <Text style={{ color: color, fontSize: 12 }}>{text}</Text>
    </View>
  );

  const Status = ({ s }) => {
    const map = {
      pendiente: { c: theme.warn, i: "cloud-upload" },
      sincronizando: { c: theme.tint, i: "sync" },
      sincronizado: { c: theme.ok, i: "checkmark-circle" },
    };
    const { c, i } = map[s] || { c: theme.sub, i: "help-circle" };
    return <Chip color={c} icon={i} text={s} />;
  };

  const Card = ({ item }) => (
    <TouchableOpacity onPress={() => setSelected(item)} style={{ backgroundColor: theme.card, borderColor: theme.border, borderWidth: 1, borderRadius: 16, padding: 14, marginBottom: 10 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: theme.text, fontSize: 16, fontWeight: "700", flex: 1, paddingRight: 10 }} numberOfLines={1}>{item.title || "(sin título)"}</Text>
        <Status s={item.status} />
      </View>
      <Text style={{ color: theme.sub, marginTop: 6 }} numberOfLines={2}>{item.content?.replace(/\n/g, " ") || "(sin contenido)"}</Text>
      <View style={{ flexDirection: "row", gap: 12, marginTop: 10, alignItems: "center" }}>
        <Chip color={theme.sub} icon="person" text={item.author || "?"} />
        <Chip color={theme.sub} icon="time" text={new Date(item.date).toLocaleString()} />
      </View>
    </TouchableOpacity>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.bg }}>
      {/* Header */}
      <View style={{ padding: 16, gap: 10, borderBottomColor: theme.border, borderBottomWidth: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.text, fontSize: 22, fontWeight: "800" }}>GitHub Posts</Text>
          <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
            {!isOnline && <Chip color={theme.danger} icon="cloud-offline" text="Sin conexión" />}
            {isOnline && <Chip color={theme.tint} icon="cloud" text="Online" />}
            <TouchableOpacity onPress={() => setEditing({ title: "", content: "" })}>
              <Ionicons name="add-circle" size={28} color={theme.ok} />
            </TouchableOpacity>
          </View>
        </View>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ flex: 1, backgroundColor: theme.card, borderColor: theme.border, borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, flexDirection: "row", alignItems: "center" }}>
            <Ionicons name="search" size={16} color={theme.sub} />
            <TextInput placeholder="Buscar por título" placeholderTextColor={theme.sub} value={qTitle} onChangeText={setQTitle} style={{ color: theme.text, padding: 8, flex: 1 }} />
          </View>
          <View style={{ width: 160, backgroundColor: theme.card, borderColor: theme.border, borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, flexDirection: "row", alignItems: "center" }}>
            <Ionicons name="filter" size={16} color={theme.sub} />
            <TextInput placeholder="Autor" placeholderTextColor={theme.sub} value={qAuthor} onChangeText={setQAuthor} style={{ color: theme.text, padding: 8, flex: 1 }} />
          </View>
        </View>
      </View>

      {/* List */}
      <FlatList
        data={visible}
        keyExtractor={(it, idx) => String(it.id || it.tempId || idx)}
        contentContainerStyle={{ padding: 16 }}
        renderItem={({ item }) => <Card item={item} />}
        refreshControl={<RefreshControl tintColor={theme.sub} refreshing={refreshing} onRefresh={fetchFirstPage} />}
        onEndReachedThreshold={0.4}
        onEndReached={loadMore}
        ListFooterComponent={loading ? (
          <View style={{ padding: 16, alignItems: "center" }}>
            <Ionicons name="sync" size={18} color={theme.sub} />
            <Text style={{ color: theme.sub, marginTop: 6 }}>Cargando más…</Text>
          </View>
        ) : null}
      />

      {/* Detail */}
      <Modal visible={!!selected} animationType="slide" onRequestClose={() => setSelected(null)}>
        <SafeAreaView style={{ flex: 1, backgroundColor: theme.bg }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 14, borderBottomColor: theme.border, borderBottomWidth: 1 }}>
            <TouchableOpacity onPress={() => setSelected(null)}><Ionicons name="chevron-back" size={26} color={theme.text} /></TouchableOpacity>
            <View style={{ flexDirection: "row", gap: 12 }}>
              <TouchableOpacity onPress={() => setEditing({ ...selected })}><Ionicons name="create" size={22} color={theme.tint} /></TouchableOpacity>
              <TouchableOpacity onPress={() => Alert.alert("Eliminar", "¿Borrar este post?", [
                { text: "Cancelar" },
                { text: "Borrar", style: "destructive", onPress: () => deleteLocal(selected) },
              ])}><Ionicons name="trash" size={22} color={theme.danger} /></TouchableOpacity>
            </View>
          </View>
          {selected && (
            <ScrollView contentContainerStyle={{ padding: 16 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: theme.text, fontSize: 20, fontWeight: "800", flex: 1, paddingRight: 10 }}>{selected.title || "(sin título)"}</Text>
                <Status s={selected.status} />
              </View>
              <View style={{ flexDirection: "row", gap: 12, marginTop: 10 }}>
                <Chip color={theme.sub} icon="person" text={selected.author || "?"} />
                <Chip color={theme.sub} icon="time" text={new Date(selected.date).toLocaleString()} />
              </View>
              <Text style={{ color: theme.sub, marginTop: 16, lineHeight: 22 }}>{selected.content || "(sin contenido)"}</Text>
            </ScrollView>
          )}
        </SafeAreaView>
      </Modal>

      {/* Create/Edit sheet */}
      <Modal visible={!!editing} animationType="fade" transparent onRequestClose={() => setEditing(null)}>
        <View style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.5)", justifyContent: "center", padding: 18 }}>
          <View style={{ backgroundColor: theme.card, borderRadius: 14, borderColor: theme.border, borderWidth: 1, padding: 14 }}>
            <Text style={{ color: theme.text, fontSize: 18, fontWeight: "800", marginBottom: 10 }}>{editing?.id || editing?.tempId ? "Editar post" : "Nuevo post"}</Text>
            <View style={{ backgroundColor: theme.bg, borderRadius: 10, borderWidth: 1, borderColor: theme.border, marginBottom: 8 }}>
              <TextInput placeholder="Título" placeholderTextColor={theme.sub} value={editing?.title} onChangeText={(v) => setEditing((e) => ({ ...e, title: v }))} style={{ color: theme.text, padding: 10 }} />
            </View>
            <View style={{ backgroundColor: theme.bg, borderRadius: 10, borderWidth: 1, borderColor: theme.border, marginBottom: 12, height: 120 }}>
              <TextInput placeholder="Contenido" placeholderTextColor={theme.sub} value={editing?.content} onChangeText={(v) => setEditing((e) => ({ ...e, content: v }))} multiline style={{ color: theme.text, padding: 10, height: 120, textAlignVertical: "top" }} />
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
              <TouchableOpacity onPress={() => setEditing(null)}><Chip color={theme.sub} icon="close" text="Cancelar" /></TouchableOpacity>
              <TouchableOpacity onPress={() => {
                const { id, tempId, title, content } = editing;
                if (!title?.trim()) return;
                if (id || tempId) updateLocal(editing, { title, content }); else createLocal(title, content);
              }}>
                <Chip color={theme.ok} icon="save" text="Guardar" />
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}
