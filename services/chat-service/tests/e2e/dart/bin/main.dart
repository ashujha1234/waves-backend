// Checks that the Dart models and socket setup written in the frontend steps
// docs (slice 0+1 and slice 2) work against the running backend.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:socket_io_client/socket_io_client.dart' as io;

const base = 'http://localhost:3000';
int pass = 0, fail = 0;
void check(String label, bool ok, [Object? info]) {
  ok ? pass++ : fail++;
  print('${ok ? "PASS" : "FAIL"}  $label${info == null ? "" : "  ->  $info"}');
}

// ---------- models, copied from the steps docs ----------
class ChatPeer {
  final String userId; final String? displayName, username, avatarUrl;
  final bool identityVerified, isOnline, hidden;
  ChatPeer.fromJson(Map<String, dynamic> j)
      : userId = j['userId'], displayName = j['displayName'], username = j['username'],
        avatarUrl = j['avatarUrl'], identityVerified = j['identityVerified'] == true,
        isOnline = j['isOnline'] == true, hidden = j['hidden'] == true;
}

class LastMessage {
  final String kind, text; final String? senderId, senderName;
  final bool isMine; final int? durationMs; final DateTime createdAt;
  LastMessage.fromJson(Map<String, dynamic> j)
      : kind = j['kind'] ?? 'text', text = j['text'] ?? '', senderId = j['senderId'],
        senderName = j['senderName'], isMine = j['isMine'] == true,
        durationMs = j['durationMs'], createdAt = DateTime.parse(j['createdAt']);
}

class Conversation {
  final String id, kind, requestState, role;
  final String? title, avatarUrl, hotspotId, categoryId, categorySlug, categoryLabel;
  final ChatPeer? peer; final LastMessage? lastMessage; final DateTime? lastMessageAt;
  final int memberCount, unreadCount; final bool muted, pinned, archived, readOnly;
  Conversation.fromJson(Map<String, dynamic> j)
      : id = j['id'], kind = j['kind'], requestState = j['requestState'], role = j['role'],
        title = j['title'], avatarUrl = j['avatarUrl'], hotspotId = j['hotspotId'],
        categoryId = j['category']?['id'], categorySlug = j['category']?['slug'],
        categoryLabel = j['category']?['label'],
        peer = j['peer'] == null ? null : ChatPeer.fromJson(j['peer']),
        lastMessage = j['lastMessage'] == null ? null : LastMessage.fromJson(j['lastMessage']),
        lastMessageAt = j['lastMessageAt'] == null ? null : DateTime.parse(j['lastMessageAt']),
        memberCount = j['memberCount'] ?? 0, unreadCount = j['unreadCount'] ?? 0,
        muted = j['muted'] == true, pinned = j['pinned'] == true,
        archived = j['archived'] == true, readOnly = j['readOnly'] == true;
}

class InboxCounts {
  final int all, unread, unreadMessages, requests, archived, archivedMuted;
  InboxCounts.fromJson(Map<String, dynamic> j)
      : all = j['all'] ?? 0, unread = j['unread'] ?? 0, unreadMessages = j['unreadMessages'] ?? 0,
        requests = j['requests'] ?? 0, archived = j['archived'] ?? 0, archivedMuted = j['archivedMuted'] ?? 0;
}

class InboxPage {
  final List<Conversation> conversations; final String? nextCursor; final InboxCounts counts;
  InboxPage.fromJson(Map<String, dynamic> json)
      : conversations = (json['data']['conversations'] as List).map((e) => Conversation.fromJson(e)).toList(),
        nextCursor = json['data']['nextCursor'],
        counts = InboxCounts.fromJson(json['data']['counts']);
}

class ApiMessage {
  final String id, conversationId, topicId, kind, text;
  final String? clientMessageId, senderId, status;
  final bool isMine; final DateTime createdAt;
  ApiMessage.fromJson(Map<String, dynamic> j, {String? myUserId})
      : id = j['id'], conversationId = j['conversationId'], topicId = j['topicId'],
        kind = j['kind'] ?? 'text', text = j['text'] ?? '', clientMessageId = j['clientMessageId'],
        senderId = j['senderId'], status = j['status'],
        isMine = j['isMine'] == true || (myUserId != null && j['senderId'] == myUserId),
        createdAt = DateTime.parse(j['createdAt']);
}

class ApiTopic {
  final String id, name; final bool isGeneral, closed; final int unreadCount;
  ApiTopic.fromJson(Map<String, dynamic> j)
      : id = j['id'], name = j['name'], isGeneral = j['isGeneral'] == true,
        closed = j['closed'] == true, unreadCount = j['unreadCount'] ?? 0;
}

// ---------- tiny http helper (the app uses Dio; same JSON) ----------
Future<(int, Map<String, dynamic>)> http(String method, String path, String token, [Object? body]) async {
  final client = HttpClient();
  final req = await client.openUrl(method, Uri.parse('$base/api/v1$path'));
  req.headers.set('Authorization', 'Bearer $token');
  req.headers.set('X-Tunnel-Skip-AntiPhishing-Page', 'true');
  if (body != null) {
    req.headers.contentType = ContentType.json;
    req.write(jsonEncode(body));
  }
  final res = await req.close();
  final text = await res.transform(utf8.decoder).join();
  client.close();
  return (res.statusCode, jsonDecode(text) as Map<String, dynamic>);
}

// ---------- socket, as ChatSocket in the steps doc ----------
io.Socket openSocket(String token) => io.io(
      base,
      io.OptionBuilder()
          .setPath('/chat-socket')
          .setTransports(['websocket'])
          .setAuth({'token': token})
          .setExtraHeaders({'X-Tunnel-Skip-AntiPhishing-Page': 'true'})
          .disableAutoConnect()
          .disableReconnection()
          .enableForceNew()
          .build(),
    );

Future<T?> firstOf<T>(Completer<T> c, [int ms = 4000]) =>
    c.future.timeout(Duration(milliseconds: ms), onTimeout: () => null as T);

Future<void> main(List<String> args) async {
  final tokenA = args[0], tokenB = args[1], userA = args[2], userB = args[3];

  // --- slice 0: connect_error shape (the doc reads err['data']['code'])
  final bad = openSocket('not-a-token');
  final badErr = Completer<dynamic>();
  bad.onConnectError((err) { if (!badErr.isCompleted) badErr.complete(err); });
  bad.connect();
  final err = await firstOf(badErr);
  String? code;
  if (err is Map) {
    final data = err['data'];
    if (data is Map) code = data['code'] as String?;
  }
  check('slice0 connect_error has data.code', code == 'ACCESS_TOKEN_INVALID', 'type=${err.runtimeType} value=$err');
  bad.dispose();

  // --- slice 0: good socket + connected event
  final sA = openSocket(tokenA), sB = openSocket(tokenB);
  final connA = Completer<dynamic>(), connB = Completer<dynamic>();
  sA.on('connected', (d) { if (!connA.isCompleted) connA.complete(d); });
  sB.on('connected', (d) { if (!connB.isCompleted) connB.complete(d); });
  final aEvents = <String, List<dynamic>>{}, bEvents = <String, List<dynamic>>{};
  for (final e in ['message.new', 'receipt.delivered', 'receipt.read', 'typing.start', 'conversation.updated', 'presence.update']) {
    sA.on(e, (d) => (aEvents[e] ??= []).add(d));
    sB.on(e, (d) => (bEvents[e] ??= []).add(d));
  }
  sB.connect();
  final cb = await firstOf(connB);
  sA.connect();
  final ca = await firstOf(connA);
  check('slice0 connected event (A)', ca is Map && ca['userId'] == userA, ca);
  check('slice0 connected event (B)', cb is Map && cb['userId'] == userB);

  // --- slice 1: inbox parses
  final (s1, inboxJson) = await http('GET', '/conversations', tokenA);
  InboxPage? inbox;
  try { inbox = InboxPage.fromJson(inboxJson); } catch (e) { print('parse error $e'); }
  check('slice1 GET /conversations parses into InboxPage', s1 == 200 && inbox != null,
      inbox == null ? null : 'rows=${inbox.conversations.length} counts.all=${inbox.counts.all} unreadMessages=${inbox.counts.unreadMessages}');
  final chat = inbox!.conversations.firstWhere((c) => c.peer?.userId == userB);
  check('slice1 row fields', chat.title != null && chat.lastMessage != null && chat.categorySlug != null,
      '${chat.title} | ${chat.lastMessage?.text} | ${chat.categorySlug} | pinned=${chat.pinned} unread=${chat.unreadCount}');
  final (sOne, oneJson) = await http('GET', '/conversations/${chat.id}', tokenA);
  check('slice1 GET /conversations/{id} parses', sOne == 200 && Conversation.fromJson(oneJson['data']).id == chat.id);

  // --- slice 1: openDirectChat parses (existing chat → 200)
  final (sd, dJson) = await http('POST', '/conversations/direct', tokenA, {'userId': userB});
  check('slice1 POST /conversations/direct parses', sd == 200 && Conversation.fromJson(dJson['data']).id == chat.id, 'status=$sd');

  // --- slice 1: ApiException code is readable
  final (sBad, badJson) = await http('GET', '/conversations?filter=x', tokenA);
  check('slice1 error body has top-level code', sBad == 400 && badJson['code'] == 'VALIDATION_FAILED', badJson['code']);

  // --- slice 2: topics + messages parse
  final (st, tJson) = await http('GET', '/conversations/${chat.id}/topics', tokenA);
  final topics = (tJson['data']['topics'] as List).map((t) => ApiTopic.fromJson(t)).toList();
  check('slice2 topics parse', st == 200 && topics.first.isGeneral, '${topics.map((t) => '${t.name}:${t.unreadCount}').join(', ')}');
  final (sm, mJson) = await http('GET', '/conversations/${chat.id}/messages?limit=30', tokenA);
  final msgs = (mJson['data']['messages'] as List).map((m) => ApiMessage.fromJson(m)).toList();
  check('slice2 messages parse (newest first)', sm == 200 && msgs.length >= 5 && !msgs.first.createdAt.isBefore(msgs.last.createdAt),
      'count=${msgs.length} receipts=${mJson['data']['receipts']}');
  check('slice2 own messages carry status', msgs.where((m) => m.isMine).every((m) => m.status != null),
      msgs.where((m) => m.isMine).map((m) => m.status).toSet());

  // --- slice 2: send, B receives live, A matches its own by clientMessageId
  final cmid = 'c-${DateTime.now().millisecondsSinceEpoch}-dart';
  final (ss, sJson) = await http('POST', '/conversations/${chat.id}/messages', tokenA, {'text': 'dart check message', 'clientMessageId': cmid});
  final sent = ApiMessage.fromJson(sJson['data']);
  check('slice2 send parses, status set', ss == 201 && sent.clientMessageId == cmid && sent.status != null, 'status=${sent.status}');
  final (sr, rJson) = await http('POST', '/conversations/${chat.id}/messages', tokenA, {'text': 'dart check message', 'clientMessageId': cmid});
  check('slice2 retry same clientMessageId → 200 same id', sr == 200 && rJson['data']['id'] == sent.id);
  await Future.delayed(const Duration(milliseconds: 1200));

  final bNew = (bEvents['message.new'] ?? []).map((p) => ApiMessage.fromJson(p['message'], myUserId: userB)).where((m) => m.id == sent.id).toList();
  check('slice2 B gets message.new, isMine=false', bNew.length == 1 && !bNew.first.isMine);
  final aNew = (aEvents['message.new'] ?? []).map((p) => ApiMessage.fromJson(p['message'], myUserId: userA)).where((m) => m.id == sent.id).toList();
  check('slice2 A own device gets message.new, isMine=true via senderId, same clientMessageId',
      aNew.length == 1 && aNew.first.isMine && aNew.first.clientMessageId == cmid);
  check('slice2 A gets receipt.delivered (B online)', (aEvents['receipt.delivered'] ?? []).any((p) => p['userId'] == userB));
  check('slice2 B gets conversation.updated', (bEvents['conversation.updated'] ?? []).any((p) => p['conversationId'] == chat.id));

  // --- slice 2: typing via socket.emit
  sB.emit('typing.start', {'conversationId': chat.id, 'topicId': topics.first.id});
  await Future.delayed(const Duration(milliseconds: 800));
  check('slice2 A gets typing.start from B', (aEvents['typing.start'] ?? []).any((p) => p['userId'] == userB));
  sB.emit('typing.stop', {'conversationId': chat.id, 'topicId': topics.first.id});

  // --- slice 2: B reads → A gets receipt.read → A's message shows seen
  final (sRead, readJson) = await http('POST', '/conversations/${chat.id}/read', tokenB, {'topicId': topics.first.id});
  await Future.delayed(const Duration(milliseconds: 800));
  check('slice2 read → unreadCount 0', sRead == 200 && readJson['data']['unreadCount'] == 0);
  final rr = (aEvents['receipt.read'] ?? []).where((p) => p['userId'] == userB).toList();
  check('slice2 A gets receipt.read, upTo covers sent message',
      rr.isNotEmpty && !DateTime.parse(rr.last['upTo']).isBefore(sent.createdAt));
  final (_, after) = await http('GET', '/conversations/${chat.id}/messages?limit=1', tokenA);
  check('slice2 status now seen', ApiMessage.fromJson(after['data']['messages'][0]).status == 'seen');

  // --- slice 2: error codes the send path shows
  final (se, eJson) = await http('POST', '/conversations/${chat.id}/messages', tokenA, {'text': '  '});
  check('slice2 empty text → VALIDATION_FAILED with details.text', se == 400 && eJson['code'] == 'VALIDATION_FAILED' && eJson['details']?['text'] != null);

  sA.dispose(); sB.dispose();
  print('\n$pass passed, $fail failed  (sent message id ${sent.id})');
  exit(fail == 0 ? 0 : 1);
}
