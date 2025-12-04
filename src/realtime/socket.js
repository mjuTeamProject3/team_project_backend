import { Server } from "socket.io";
import { verifyJwt } from "../utils/jwt.util.js";
import { getCompatibilityScore } from "../services/saju.service.js";
import { getSajuTopics } from "../services/fortune.service.js";
import { saveReport } from "../services/report.service.js";
import { prisma } from "../configs/db.config.js";

// In-memory state (single instance server)
const userIdToSocket = new Map();
const socketIdToUser = new Map();
const waitingQueues = {
  text: [],  // 텍스트 채팅 대기열
  video: []  // 영상 통화 대기열
};
const rooms = new Map(); // roomId -> { a: userId, b: userId, type: 'text' | 'video', topicsSuggested?: boolean, compatibilityVisible?: boolean }

// Socket.io 인스턴스를 저장할 변수
let socketIOInstance = null;

const makeRoomId = (a, b) => `room_${[a, b].sort().join("_")}`;

// 친구 채팅 메시지를 Socket.io로 실시간 전달하는 헬퍼 함수
export const sendFriendMessage = (toUserId, messageData) => {
  if (!socketIOInstance) {
    console.warn('[friend:message] Socket.io 인스턴스가 아직 초기화되지 않았습니다.');
    return false;
  }

  console.log(`[friend:message] 메시지 전송 시도: toUserId=${toUserId}, fromUserId=${messageData.fromUserId}`);
  console.log(`[friend:message] 현재 연결된 사용자 수: ${userIdToSocket.size}`);
  console.log(`[friend:message] 연결된 사용자 ID 목록:`, Array.from(userIdToSocket.keys()));

  const targetSocket = userIdToSocket.get(toUserId);
  if (targetSocket) {
    targetSocket.emit('friend:message', messageData);
    console.log(`[friend:message] ✅ 메시지 전송 성공: toUserId=${toUserId}, fromUserId=${messageData.fromUserId}, text=${messageData.text?.substring(0, 20) || '이미지'}`);
    return true;
  } else {
    console.log(`[friend:message] ❌ 사용자 ${toUserId}가 온라인이 아닙니다. (현재 연결된 사용자: ${Array.from(userIdToSocket.keys()).join(', ')})`);
    return false;
  }
};

export const initSocket = (httpServer, { corsOptions }) => {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOptions?.origin || "*",
      credentials: true,
    },
  });

  const cleanupUser = (userId) => {
    const socket = userIdToSocket.get(userId);
    if (socket) {
      userIdToSocket.delete(userId);
      socketIdToUser.delete(socket.id);
    }
    // Remove from both queues
    const textIdx = waitingQueues.text.indexOf(userId);
    if (textIdx >= 0) waitingQueues.text.splice(textIdx, 1);
    const videoIdx = waitingQueues.video.indexOf(userId);
    if (videoIdx >= 0) waitingQueues.video.splice(videoIdx, 1);
    // End rooms containing this user
    for (const [roomId, pair] of rooms) {
      if (pair.a === userId || pair.b === userId) {
        // 타입에 따라 다른 이벤트 전송
        const endEvent = pair.type === 'video' ? "video:ended" : "chat:ended";
        io.to(roomId).emit(endEvent, { reason: "disconnect" });
        rooms.delete(roomId);
        for (const s of io.of("/").adapter.rooms.get(roomId) || []) {
          const client = io.sockets.sockets.get(s);
          client?.leave(roomId);
        }
      }
    }
  };

  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;
      if (!token) return next(new Error("no_token"));
      const decoded = verifyJwt(token);
      const userId = decoded?.payload?.userId;
      if (!userId) return next(new Error("invalid_token"));
      socket.data.userId = userId;
      console.log(`[socket] auth ok user=${userId}`);
      return next();
    } catch (e) {
      console.error(`[socket] auth fail: ${e?.message||e}`);
      return next(e);
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    userIdToSocket.set(userId, socket);
    socketIdToUser.set(socket.id, userId);
    // 사용자 개인 알림 룸에 조인
    socket.join(`user_${userId}`);
    console.log(`[socket] connected user=${userId} sid=${socket.id}`);

    // Debug any events
    socket.onAny((event) => { if (event !== "message:send") console.log(`[onAny] user=${userId} event=${event}`); });

    socket.on("queue:join", async ({ type = 'text' } = {}) => {
      const queueType = type === 'video' ? 'video' : 'text';
      const queue = waitingQueues[queueType];
      console.log(`[queue] join user=${userId} type=${queueType}`);
      
      if (!queue.includes(userId)) queue.push(userId);
      
      // Try match
      if (queue.length >= 2) {
        const a = queue.shift();
        const b = queue.shift();
        const roomId = makeRoomId(a, b);
        rooms.set(roomId, { 
          a, 
          b, 
          type: queueType,
          compatibilityVisible: true 
        });
        console.log(`[match] room=${roomId} a=${a} b=${b} type=${queueType}`);
        
        const saju = await getCompatibilityScore({ userIdA: a, userIdB: b });
        let aUser = null, bUser = null;
        try {
          aUser = await prisma.user.findUnique({ where: { id: a }, select: { username: true } });
          bUser = await prisma.user.findUnique({ where: { id: b }, select: { username: true } });
        } catch {}
        
        // rooms에 전체 궁합 분석 결과 저장 (대화 주제 추천에 사용)
        const roomData = rooms.get(roomId);
        if (roomData && saju.fullAnalysis) {
          roomData.fullAnalysis = saju.fullAnalysis;
          rooms.set(roomId, roomData);
        }
        
        const sa = userIdToSocket.get(a);
        const sb = userIdToSocket.get(b);
        sa?.join(roomId);
        sb?.join(roomId);
        // initiator 결정: userId가 작은 쪽이 initiator
        const isAInitiator = a < b;
        const payloadA = { 
          roomId, 
          userId: a,
          partnerId: b, 
          partnerUsername: bUser?.username || null, 
          compatibility: saju,
          type: queueType,
          compatibilityVisible: true,
          isInitiator: isAInitiator
        };
        const payloadB = { 
          roomId, 
          userId: b,
          partnerId: a, 
          partnerUsername: aUser?.username || null, 
          compatibility: saju,
          type: queueType,
          compatibilityVisible: true,
          isInitiator: !isAInitiator
        };
        sa?.emit("match:found", payloadA);
        sb?.emit("match:found", payloadB);
      } else {
        socket.emit("queue:waiting", { position: queue.indexOf(userId) + 1, type: queueType });
      }
    });

    socket.on("queue:leave", ({ type = 'text' } = {}) => {
      const queueType = type === 'video' ? 'video' : 'text';
      const queue = waitingQueues[queueType];
      const index = queue.indexOf(userId);
      if (index > -1) {
        queue.splice(index, 1);
        console.log(`[queue] leave user=${userId} type=${queueType}`);
      }
    });

    socket.on("message:send", ({ roomId, text, imageUrl, isSystem }) => {
      let rid = roomId;
      if (!rooms.has(rid)) {
        for (const [r, p] of rooms) { if (p.a === userId || p.b === userId) { rid = r; break; } }
      }
      if (!rooms.has(rid)) return;
      if (!text && !imageUrl) return;
      
      // 시스템 메시지 중복 체크 (같은 방에서 최근 5초 이내 같은 텍스트가 있으면 무시)
      if (isSystem && text) {
        const pair = rooms.get(rid);
        if (pair) {
          const recentMessages = pair.recentSystemMessages || [];
          const isDuplicate = recentMessages.some(msg => 
            msg.text === text && (Date.now() - msg.timestamp) < 5000
          );
          
          if (isDuplicate) {
            console.log(`[message] 중복 시스템 메시지 무시: ${text.substring(0, 20)}...`);
            return;
          }
          
          // 최근 메시지 기록
          if (!pair.recentSystemMessages) {
            pair.recentSystemMessages = [];
          }
          pair.recentSystemMessages.push({ text, timestamp: Date.now() });
          // 최근 10개만 유지
          if (pair.recentSystemMessages.length > 10) {
            pair.recentSystemMessages.shift();
          }
          
          // 대화 주제 사용 시 방 전체 카운터 증가
          if (pair.topicsRequestCount === undefined) {
            pair.topicsRequestCount = 0;
          }
          pair.topicsRequestCount += 1;
          console.log(`[topics] Room ${rid} topic used, count: ${pair.topicsRequestCount}/3`);
          rooms.set(rid, pair);
        }
      }
      
      io.to(rid).emit("message:new", { userId, text: text || '', imageUrl: imageUrl || null, ts: Date.now(), isSystem: isSystem || false });
    });

    socket.on("chat:end", ({ roomId, reason }, cb) => {
      console.log(`[end] request by user=${userId} roomId=${roomId||"?"}`);
      let rid = roomId;
      let pair = rooms.get(rid) || null;
      if (!pair) {
        for (const [r, p] of rooms) {
          if (p.a === userId || p.b === userId) { pair = p; rid = r; break; }
        }
      }
      if (!pair) {
        for (const r of socket.rooms) { if (r !== socket.id && rooms.has(r)) { pair = rooms.get(r); rid = r; break; } }
      }
      if (!pair) { cb && cb({ ok: false, error: "room_not_found" }); return; }
      // Notify first, then remove participants from the room, then clean state
      // 타입에 따라 다른 이벤트 전송
      const endEvent = pair.type === 'video' ? "video:ended" : "chat:ended";
      io.to(rid).emit(endEvent, { reason: reason || "ended" });
      const socketsInRoom = new Set(io.of("/").adapter.rooms.get(rid) || []);
      for (const s of socketsInRoom) { const client = io.sockets.sockets.get(s); client?.leave(rid); }
      rooms.delete(rid);
      console.log(`[end] closed room=${rid} type=${pair.type}`);
      cb && cb({ ok: true });
    });

    socket.on("user:report", async ({ roomId, reason }) => {
      try {
        console.log(`[report] by user=${userId} roomId=${roomId||"?"}`);
        if (!reason) { socket.emit("user:reported", { ok: false, error: "신고 사유가 필요합니다." }); return; }
        let rid = roomId; let pair = rooms.get(rid) || null;
        if (!pair) { for (const [r, p] of rooms) { if (p.a === userId || p.b === userId) { pair = p; rid = r; break; } } }
        if (!pair) { socket.emit("user:reported", { ok:false, error:"방 정보를 찾을 수 없습니다."}); return; }
        const targetUserId = pair.a === userId ? pair.b : pair.a;
        const target = await prisma.user.findUnique({ where: { id: targetUserId } });
        const targetUsername = target?.username || null;
        await saveReport({ reporterUserId: userId, targetUserId, targetUsername, roomId: rid, reason: reason || null });
        socket.emit("user:reported", { ok: true });
        console.log(`[report] saved against user=${targetUserId}`);
        
        // 신고 후 자동으로 채팅 종료 처리
        // 신고한 사람에게는 user:reported만 보내고, 신고당한 사람에게만 chat:ended 전송
        const endEvent = pair.type === 'video' ? "video:ended" : "chat:ended";
        // 신고당한 사람의 소켓 찾기
        const targetSocket = userIdToSocket.get(targetUserId);
        if (targetSocket) {
          targetSocket.emit(endEvent, { reason: "reported", reporterId: userId });
        }
        const socketsInRoom = new Set(io.of("/").adapter.rooms.get(rid) || []);
        for (const s of socketsInRoom) { const client = io.sockets.sockets.get(s); client?.leave(rid); }
        rooms.delete(rid);
        console.log(`[report] closed room=${rid} type=${pair.type} due to report`);
      } catch (e) {
        console.error("user:report error", e?.message || e);
        socket.emit("user:reported", { ok: false, error: String(e?.message || e) });
      }
    });

    socket.on("topics:suggest", async ({ roomId, context }) => {
      try {
        let rid = roomId; let pair = rooms.get(rid) || null;
        if (!pair) { for (const [r, p] of rooms) { if (p.a === userId || p.b === userId) { pair = p; rid = r; break; } } }
        if (!pair) {
          console.warn(`[topics] Room not found for user=${userId}`);
          socket.emit("topics:list", { topics: [], maxReached: false });
          return;
        }
        
        // 방 전체 요청 횟수 초기화 (없으면 0)
        if (pair.topicsRequestCount === undefined) {
          pair.topicsRequestCount = 0;
        }
        
        // 방 전체에서 3번 제한 체크
        if (pair.topicsRequestCount >= 3) {
          console.log(`[topics] Room ${rid} has reached max requests (3)`);
          // 방 전체에 최대 횟수 도달 알림
          io.to(rid).emit("topics:list", { topics: [], maxReached: true });
          return;
        }
        
        // 주제가 아직 생성되지 않았으면 생성
        if (!pair.topics || pair.topics.length === 0) {
          // fullAnalysis가 없으면 재시도: 매칭 시점의 궁합 분석을 다시 가져오기
          if (!pair.fullAnalysis) {
            console.warn(`[topics] No fullAnalysis for room=${rid}, attempting to fetch...`);
            try {
              const saju = await getCompatibilityScore({ userIdA: pair.a, userIdB: pair.b });
              if (saju.fullAnalysis) {
                pair.fullAnalysis = saju.fullAnalysis;
                rooms.set(rid, pair);
                console.log(`[topics] fullAnalysis retrieved and saved for room=${rid}`);
              } else {
                console.warn(`[topics] Could not retrieve fullAnalysis for room=${rid}`);
              }
            } catch (e) {
              console.error(`[topics] Error fetching fullAnalysis:`, e?.message || e);
            }
          }
          
          let topics = [];
          if (pair.fullAnalysis) {
            // 궁합 분석 결과가 있으면 FortuneAPI 사용
            try {
              topics = await getSajuTopics(pair.fullAnalysis);
              console.log(`[topics] FortuneAPI 추천: ${topics.length}개 주제`);
              // 주제 개수를 3개로 제한
              topics = topics.slice(0, 3);
              
              // 방에 주제 저장 (공통 주제 목록)
              pair.topics = topics;
              rooms.set(rid, pair);
              console.log(`[topics] Saved ${topics.length} topics for room=${rid}`);
            } catch (e) {
              console.error("[topics] FortuneAPI error:", e?.message || e);
              // FortuneAPI 실패 시 빈 배열 반환
              topics = [];
            }
          } else {
            console.warn(`[topics] Still no fullAnalysis for room=${rid} after retry`);
          }
        }
        
        // 요청 횟수 증가
        pair.topicsRequestCount += 1;
        rooms.set(rid, pair);
        
        // 현재 요청 횟수에 해당하는 주제 하나만 반환 (0-based index이므로 -1)
        const topicIndex = pair.topicsRequestCount - 1;
        let selectedTopic = null;
        
        if (pair.topics && pair.topics.length > topicIndex) {
          selectedTopic = pair.topics[topicIndex];
        }
        
        // 방 전체에 주제 브로드캐스트 (양쪽 모두에게 같은 주제 전송)
        if (selectedTopic) {
          console.log(`[topics] Broadcasting topic ${pair.topicsRequestCount}/3 to room ${rid}: ${selectedTopic}`);
          io.to(rid).emit("topics:list", { topics: [selectedTopic], maxReached: false });
        } else {
          console.warn(`[topics] No topic available at index ${topicIndex}`);
          io.to(rid).emit("topics:list", { topics: [], maxReached: false });
        }
      } catch (e) {
        console.error("topics:suggest error", e?.message || e);
        socket.emit("topics:list", { topics: [], maxReached: false });
      }
    });

    // WebRTC 시그널링 이벤트들
    socket.on("webrtc:offer", ({ roomId, offer }) => {
      const room = rooms.get(roomId);
      if (!room || (room.a !== userId && room.b !== userId)) {
        console.log(`[webrtc] offer rejected: user=${userId} roomId=${roomId}`);
        return;
      }
      console.log(`[webrtc] offer from user=${userId} roomId=${roomId}`);
      // 상대방에게 offer 전달
      io.to(roomId).except(socket.id).emit("webrtc:offer", { offer });
    });

    socket.on("webrtc:answer", ({ roomId, answer }) => {
      const room = rooms.get(roomId);
      if (!room || (room.a !== userId && room.b !== userId)) {
        console.log(`[webrtc] answer rejected: user=${userId} roomId=${roomId}`);
        return;
      }
      console.log(`[webrtc] answer from user=${userId} roomId=${roomId}`);
      // 상대방에게 answer 전달
      io.to(roomId).except(socket.id).emit("webrtc:answer", { answer });
    });

    socket.on("webrtc:ice-candidate", ({ roomId, candidate }) => {
      const room = rooms.get(roomId);
      if (!room || (room.a !== userId && room.b !== userId)) {
        return;
      }
      // 상대방에게 ICE candidate 전달
      io.to(roomId).except(socket.id).emit("webrtc:ice-candidate", { candidate });
    });

    // 궁합도 표시/숨김 토글
    socket.on("compatibility:toggle", ({ roomId, visible }, cb) => {
      let rid = roomId;
      let pair = rooms.get(rid) || null;
      if (!pair) {
        for (const [r, p] of rooms) {
          if (p.a === userId || p.b === userId) { pair = p; rid = r; break; }
        }
      }
      if (!pair || (pair.a !== userId && pair.b !== userId)) {
        return cb?.({ ok: false, error: "room_not_found" });
      }
      
      pair.compatibilityVisible = visible;
      rooms.set(rid, pair);
      
      // 양쪽 사용자에게 상태 동기화
      io.to(rid).emit("compatibility:visibility", { visible });
      console.log(`[compatibility] toggle user=${userId} roomId=${rid} visible=${visible}`);
      cb?.({ ok: true });
    });

    socket.on("disconnect", () => { cleanupUser(userId); });
  });

  // Socket.io 인스턴스를 전역 변수에 저장
  socketIOInstance = io;

  return io;
};


