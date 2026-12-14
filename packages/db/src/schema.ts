interface Owner { owner_id: string }
interface MatterKey extends Owner { matter_id: string, topic: number }
interface Message extends MatterKey { message_id: string, version: number, position: number, body: string }
interface CandidateKey extends MatterKey { candidate_id: string }
interface Candidate extends CandidateKey {
  version: number
  status: 'pending' | 'accepted' | 'rejected' | 'stale'
  message_id: string
  source_version: number
  start_offset: number
  end_offset: number
  quote: string
  claim: string
  expires_at_ms: number
}

export interface Database {
  principal: Owner
  guest_session: Owner & { token_hash: string }
  matter: MatterKey & { version: number }
  matter_message: Message
  candidate: Candidate
  ledger_entry: CandidateKey & { accepted_version: number }
  request_receipt: MatterKey & { request_id: string, digest: string, version: number }
}
