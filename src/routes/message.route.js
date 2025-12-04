import express from 'express';
import * as msgService from '../services/message.service.js';
import { sendFriendMessage } from '../realtime/socket.js';
import { verifyAccessToken } from '../middlewares/auth.middleware.js';
const route = express.Router();

route.post('/', verifyAccessToken, async (req, res, next) => {
  try {
    const fromUserId = req.user?.userId;
    console.log(`[message.route] 인증 정보 확인: req.user=`, req.user, `fromUserId=${fromUserId}`);
    
    if (!fromUserId) {
      console.error(`[message.route] fromUserId가 없습니다. req.user:`, req.user);
      return res.status(401).json({
        resultType: 'FAIL',
        error: { errorCode: 'unauthorized', reason: '사용자 인증이 필요합니다.' },
        success: null,
      });
    }
    const { toUserId, text, imageUrl } = req.body;
    console.log(`[message.route] 메시지 전송 요청: fromUserId=${fromUserId}, toUserId=${toUserId}, text=${text?.substring(0, 20) || '이미지'}`);
    
    if (!toUserId) {
      return res.status(400).json({
        resultType: 'FAIL',
        error: { errorCode: 'bad_request', reason: '받는 사람 ID가 필요합니다.' },
        success: null,
      });
    }
    
    const msg = await msgService.sendMessage({ fromUserId, toUserId, text, imageUrl });
    console.log(`[message.route] 메시지 저장 완료: messageId=${msg.id}`);
    
    // Socket.io로 상대방에게 실시간 메시지 전달
    const socketResult = sendFriendMessage(toUserId, {
      fromUserId,
      toUserId,
      text: msg.text,
      imageUrl: msg.imageUrl,
      createdAt: msg.createdAt.toISOString(),
    });
    
    console.log(`[message.route] Socket.io 전송 결과: ${socketResult ? '성공' : '실패'}`);
    
    res.json(msg);
  } catch (e) { 
    console.error(`[message.route] 메시지 전송 에러:`, e.message || e);
    next(e); 
  }
});

route.get('/:partnerId', verifyAccessToken, async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({
        resultType: 'FAIL',
        error: { errorCode: 'unauthorized', reason: '사용자 인증이 필요합니다.' },
        success: null,
      });
    }
    const partnerUserId = +req.params.partnerId;
    console.log(`[message.route] 채팅 히스토리 조회: userId=${userId}, partnerId=${partnerUserId}`);
    const msgs = await msgService.getChatHistory({ userId, partnerUserId });
    console.log(`[message.route] 채팅 히스토리 조회 결과: ${msgs.length}개 메시지`);
    // 메시지를 시간순으로 정렬 (오래된 것부터)
    const sortedMsgs = msgs.reverse();
    res.success({ messages: sortedMsgs });
  } catch (e) { next(e); }
});

export default route;
