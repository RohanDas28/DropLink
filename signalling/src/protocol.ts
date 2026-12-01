import { z } from "zod";

const PeerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional();

const RoomIdSchema = z
  .string()
  .trim()
  .min(12)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

const TokenSchema = z
  .string()
  .trim()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

const PeerIdSchema = z
  .string()
  .trim()
  .min(4)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

const PasswordSchema = z.string().min(1).max(128).optional();

const MaxParticipantsSchema = z.number().int().min(2).max(50);

const SdpSchema = z.object({
  type: z.enum(["offer", "answer", "pranswer", "rollback"]),
  sdp: z.string().max(32768),
});

const CandidateSchema = z
  .object({
    candidate: z.string().max(2048),
    sdpMid: z.string().max(64).nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
    usernameFragment: z.string().max(256).nullable().optional(),
  })
  .nullable();

export const ClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("create-room"),
    peerName: PeerNameSchema,
    password: PasswordSchema,
    maxParticipants: MaxParticipantsSchema.optional(),
  }),
  z.object({
    type: z.literal("room-info"),
    roomId: RoomIdSchema,
    joinToken: TokenSchema,
  }),
  z.object({
    type: z.literal("join-room"),
    roomId: RoomIdSchema,
    joinToken: TokenSchema,
    password: PasswordSchema,
    peerName: PeerNameSchema,
    reconnectToken: TokenSchema.optional(),
  }),
  z.object({
    type: z.literal("set-room-capacity"),
    roomId: RoomIdSchema,
    maxParticipants: MaxParticipantsSchema,
  }),
  z.object({
    type: z.literal("signal"),
    roomId: RoomIdSchema,
    toPeerId: PeerIdSchema.optional(),
    kind: z.enum(["offer", "answer", "ice-candidate", "ice-restart", "bye"]),
    sdp: SdpSchema.optional(),
    candidate: CandidateSchema.optional(),
  }),
  z.object({
    type: z.literal("request-turn"),
    roomId: RoomIdSchema,
  }),
  z.object({
    type: z.literal("update-peer"),
    roomId: RoomIdSchema,
    peerName: z.string().trim().min(1).max(64),
  }),
  z.object({
    type: z.literal("leave-room"),
    roomId: RoomIdSchema,
  }),
  z.object({
    type: z.literal("close-room"),
    roomId: RoomIdSchema,
  }),
  z.object({
    type: z.literal("ping"),
    ts: z.number().finite().optional(),
  }),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export type PeerRole = "host" | "guest";

export type SignallingErrorCode =
  | "INVALID_MESSAGE"
  | "RATE_LIMITED"
  | "AUTH_LOCKED"
  | "ROOM_NOT_FOUND"
  | "INVALID_TOKEN"
  | "PASSWORD_REQUIRED"
  | "INVALID_PASSWORD"
  | "ROOM_FULL"
  | "SENDER_OFFLINE"
  | "NOT_IN_ROOM"
  | "NOT_HOST"
  | "PEER_UNAVAILABLE";
