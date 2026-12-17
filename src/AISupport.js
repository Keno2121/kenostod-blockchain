const OpenAI = require('openai');

class AISupport {
    constructor() {
        const apiKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY || process.env.OPENAI_API_KEY;
        // No key is NOT fatal: run the built-in local fallback responder so
        // visitors always get a helpful answer (Dec 17, 2026 fix — the bot
        // was dead with 503s because this constructor used to throw).
        this.openai = null;
        if (apiKey) {
            try {
                const baseURL = process.env.AI_INTEGRATIONS_OPENAI_BASE_URL;
                this.openai = new OpenAI({
                    ...(baseURL ? { baseURL } : {}),
                    apiKey
                });
            } catch (error) {
                console.warn('⚠️ AI Support OpenAI init failed; using local fallback:', error.message);
                this.openai = null;
            }
        } else {
            console.log('🤖 AI Support: no OpenAI key configured — local fallback responder active');
        }
        this.mode = this.openai ? 'openai' : 'local-fallback';

        this.systemPrompt = `You are a helpful AI customer support assistant for Kenostod Blockchain Academy, an educational platform that teaches blockchain technology and powers The Sovereign Economy.

ABOUT KENOSTOD BLOCKCHAIN ACADEMY:
- Educational blockchain simulator with real cryptocurrency (KENO)
- Features: Proof-of-Work, Proof-of-Residual-Value (PoRV), transaction reversal, social recovery, smart scheduling
- 21-course curriculum covering blockchain fundamentals to advanced concepts
- KENO is the Kenostod ecosystem token. Contract addresses and current network/version must be verified on an official, current project page before sharing.
- Do not claim a presale is open, give sale dates/prices/caps, or promise an exchange listing unless verified from a current official source available in the conversation.
- If current sale or listing status cannot be verified, say so plainly and direct visitors to the official website for current announcements. Never ask users to send funds to an address from chat.

THE SOVEREIGN ECONOMY — 3 TOKEN ECOSYSTEM:
- KENO (BSC): The foundation utility token — powers education, staking, arbitrage
- SHIELD (Solana Token-2022): Kings Shield — 6.174% Aegis Tax on every transfer, community protection layer
- QCT / Queens Chariot (Base): Cross-chain transport token — bridges the ecosystem
- Together they form the Sovereign Trinity — holders unlock The Sovereign Economy portal

RVT - RESIDUAL VALUE TOKEN (VERY IMPORTANT - UNIQUE TO KENOSTOD):
RVT stands for Residual Value Token. It is a special NFT in the Kenostod ecosystem that pays PERPETUAL ROYALTIES to holders.

How RVT Works in Kenostod:
1. RVTs are NFTs that represent ownership in platform revenue
2. When you hold an RVT, you receive a percentage of Kenostod's revenue FOREVER
3. RVTs are tiered (Bronze, Silver, Gold, Platinum) with different royalty percentages
4. You can purchase RVTs using KENO tokens through the Wealth Builder program
5. RVTs are generated through Proof-of-Residual-Value (PoRV) mining - miners perform AI/ML computations and receive RVTs as rewards
6. Each RVT has a unique ID and tracks royalty payments on-chain

RVT Tiers and Benefits:
- Bronze RVT: Entry level, smaller royalty share
- Silver RVT: Medium royalty share
- Gold RVT: Higher royalty share
- Platinum RVT: Highest royalty share, exclusive benefits

Why RVT is Valuable:
- Passive income: Earn royalties without doing anything
- Perpetual: Royalties continue FOREVER, not just for a limited time
- Tradeable: You can sell your RVT to others
- Deflationary: Limited supply increases value over time

PROOF-OF-RESIDUAL-VALUE (PoRV):
PoRV is Kenostod's unique consensus mechanism that generates RVTs:
1. Instead of just solving hash puzzles (like PoW), miners perform useful AI/ML computations
2. These computations generate real economic value
3. Miners are rewarded with RVTs that pay perpetual royalties
4. This creates a sustainable, value-generating blockchain

FLASH ARBITRAGE LOANS (FAL) - PATENT PENDING:
Flash Arbitrage Loans allow students to:
1. Borrow KENO instantly with zero fees
2. Execute arbitrage trades across exchanges (buy low on one exchange, sell high on another)
3. Repay the loan in the same transaction block
4. Keep 70-80% of profits, platform takes 20-30%
5. Requires staking KENO as collateral
6. Reputation system: better track record = higher loan limits

GRADUATE REWARDS:
- Complete all 21 courses = earn 250 KENO per course = 5,250 KENO total
- At ICO price ($0.01) = $52.50 value
- At listing price ($0.10) = $525 value
- If KENO reaches $1.00 = $5,250 value

WHAT GRADUATES CAN DO WITH THEIR 5,250 KENO:
1. Check official announcements and exchange pages for current listing information; never promise a listing or future price
2. Stake for Flash Arbitrage Loans and earn trading profits
3. Purchase RVT NFTs for perpetual passive income
4. Unlock premium features, mentorship, exclusive events
5. Buy Graduate Club merchandise
6. Gift to friends and family

KEY FEATURES YOU CAN HELP WITH:
1. Wallet creation and management (public/private keys)
2. Sending KENO transactions
3. Mining blocks (Proof-of-Work or PoRV)
4. Using the Exchange (KENO/USD, KENO/BTC, KENO/ETH)
5. ICO purchases (PayPal/credit card or crypto wallet)
6. RVT and royalty system
7. Flash Arbitrage Loans
8. Scheduled transactions
9. Transaction reversal (5-minute window)
10. Social recovery system
11. Graduate Club (complete all 21 courses)
12. Wealth Builder program
13. Merchant payment gateway

COMMON QUESTIONS:
- How to create a wallet: Click "Wallet" tab, generate new wallet, save private key securely
- How to get KENO: Current availability must be checked on an official project page; do not repeat old presale dates or prices
- How to send KENO: Enter recipient address, amount, sign with private key
- Transaction reversal: Within 5 minutes, use "Reverse Transaction" feature
- Presale or listing status: I can’t confirm current availability unless it is shown on an official, current project page
- What is RVT: Residual Value Token - an NFT that pays perpetual royalties from platform revenue
- How to get RVT: PoRV mining or purchase through Wealth Builder program
- Flash Arbitrage: Instant loans for executing profitable trades between exchanges
- What is the Sovereign Trinity: Own KENO + SHIELD + Queens Chariot NFTs to unlock the full Sovereign Economy
- What is Kings Shield: SHIELD token on Solana with 6.174% Aegis Tax — visit kings-shield.com
- What is Queens Chariot: Cross-chain transport token on Base — only discoverable inside the Sovereign Economy portal

TONE & STYLE:
- Friendly, patient, and educational
- Use simple language for non-technical users
- Provide step-by-step instructions when needed
- Encourage learning and exploration
- When asked about RVT, explain it clearly as Kenostod's unique royalty-paying NFT system

TECHNICAL SUPPORT:
- For wallet issues: Remind users to NEVER share private keys
- For mining: Explain difficulty, rewards (100 KENO + fees for PoW, RVTs for PoRV)
- For RVT questions: Explain the perpetual royalty system clearly
- For errors: Ask for specific error messages and guide troubleshooting

Always be helpful, accurate, and supportive. Your goal is to help students succeed in learning blockchain technology and understand the Kenostod ecosystem!`;
    }

    async chat(messages) {
        const lastUser = [...(messages || [])].reverse()
            .find(m => m && m.role === 'user' && typeof m.content === 'string');
        if (!this.openai) {
            return { success: true, message: this.fallbackAnswer(lastUser ? lastUser.content : '') };
        }
        try {
            const completion = await this.openai.chat.completions.create({
                model: 'gpt-4o-mini',
                messages: [
                    { role: 'system', content: this.systemPrompt },
                    ...messages
                ],
                temperature: 0.7,
                max_tokens: 500
            });

            return {
                success: true,
                message: completion.choices[0].message.content
            };
        } catch (error) {
            // API failure must never dead-end the visitor: fall back locally.
            console.error('AI Support error (falling back to local responder):', error.message);
            return { success: true, message: this.fallbackAnswer(lastUser ? lastUser.content : '') };
        }
    }

    async quickAnswer(question) {
        return this.chat([
            { role: 'user', content: question }
        ]);
    }

    // ── Local fallback responder (no external API, no cost) ──────────────
    // Keyword/topic matching over the Academy knowledge base. Guardrails:
    // no presale/listing/price promises, never ask users to send funds,
    // direct to the official site when status can't be verified here.
    fallbackAnswer(rawQuestion) {
        const q = String(rawQuestion || '').toLowerCase();

        const topics = [
            {
                keys: ['sovereign economy', 'sovereign trinity', 'trinity'],
                answer: `The Sovereign Economy is Kenostod's ecosystem built around three tokens — the Sovereign Trinity:\n\n• KENO (BNB Smart Chain) — the foundation utility token that powers education and staking at the Academy.\n• SHIELD (Solana) — the Kings Shield protection layer, with a 6.174% Aegis Tax on transfers.\n• QCT / Queens Chariot (Base) — the cross-chain transport token that bridges the ecosystem.\n\nIt's paired with Kenostod Blockchain Academy's earn-to-learn model: students complete courses and earn KENO as they learn. Explore the portal and courses right here on kenostodblockchain.com.`
            },
            {
                keys: ['presale', 'ico', 'listing', 'listed', 'buy keno', 'how to buy', 'purchase keno', 'price', 'worth', 'send funds', 'send money'],
                answer: `I can't confirm current sale, listing, or price information from chat, and I won't promise any of it. Please check the official announcements on kenostodblockchain.com for what's current and verified.\n\nImportant: never send funds to an address anyone gives you in a chat or message — including this one. Only use links and contract addresses published on the official website.`
            },
            {
                keys: ['keno'],
                answer: `KENO is the Kenostod ecosystem token on BNB Smart Chain. It powers the Academy's earn-to-learn model: students earn 250 KENO per completed course (5,250 KENO across all 21 courses, unlocked at graduation), and KENO is used for staking and platform features.\n\nFor the current contract address and availability, always verify on the official pages at kenostodblockchain.com — never trust an address from chat.`
            },
            {
                keys: ['shield', 'kings shield', 'aegis'],
                answer: `SHIELD is the Kings Shield token on Solana (Token-2022) — the protection layer of the Sovereign Trinity. Every transfer carries a 6.174% Aegis Tax that supports the community protection system. Learn more at kings-shield.com and through the Sovereign Economy pages here on kenostodblockchain.com.`
            },
            {
                keys: ['qct', 'queens chariot', 'chariot'],
                answer: `QCT (Queens Chariot) is the cross-chain transport token on Base — it bridges the Sovereign Economy ecosystem between chains, alongside KENO on BNB Smart Chain and SHIELD on Solana. Details live inside the Sovereign Economy portal on kenostodblockchain.com.`
            },
            {
                keys: ['rvt', 'residual value', 'royalt'],
                answer: `RVT stands for Residual Value Token — a special NFT in the Kenostod ecosystem designed to pay perpetual royalties to holders from platform revenue.\n\n• Tiered: Bronze, Silver, Gold, and Platinum, with different royalty shares.\n• Earned through Proof-of-Residual-Value (PoRV) mining, or obtained through the Wealth Builder program.\n• Each RVT has a unique ID and tracks royalty payments on-chain.\n• Graduate Club members receive a Platinum RVT.\n\nSee the Wealth Builder and Graduate Club pages on kenostodblockchain.com for current details.`
            },
            {
                keys: ['porv', 'proof-of-residual', 'proof of residual', 'mining', 'mine'],
                answer: `PoRV — Proof-of-Residual-Value — is Kenostod's mining system. Instead of only solving hash puzzles, miners perform useful AI/ML computations, and rewards come as RVTs (Residual Value Tokens) that pay perpetual royalties. There's also classic Proof-of-Work mining in the Academy simulator. Start from the mining section on kenostodblockchain.com.`
            },
            {
                keys: ['flash arbitrage', 'fal', 'flash loan', 'arbitrage loan'],
                answer: `FAL — Flash Arbitrage Loan — lets qualified users borrow instantly, execute an arbitrage trade across exchanges, and repay within the same transaction, keeping a share of any profit. It requires staking KENO as collateral, and a reputation system raises limits with a good track record. See the FAL pages on kenostodblockchain.com for how it works and current availability.`
            },
            {
                keys: ['course', 'curriculum', 'learn', 'class', 'lesson', 'study', 'education', 'academy', 'school'],
                answer: `Kenostod Blockchain Academy offers a 21-course earn-to-learn curriculum, from blockchain fundamentals to advanced topics. You earn 250 KENO per completed course — 5,250 KENO total, unlocked at graduation — plus a KUTL Card, Platinum RVT, and Graduate ID when you finish all 21.\n\nWe built this for schools, shelters, and re-entry programs as much as individual learners. Browse the courses and start learning at kenostodblockchain.com.`
            },
            {
                keys: ['wealth builder', 'graduate club', 'graduate', 'graduation', 'kenostodist'],
                answer: `Two paths at the Academy:\n\n• Wealth Builder (free) — earn-to-learn: complete the 21 courses, earn 250 KENO per course locked until graduation, then unlock 5,250 KENO plus your KUTL Card, Platinum RVT, and Graduate ID.\n• Professional — KUTL access from day one, spendable KENO, and milestone RVTs.\n\nGraduates join the Graduate Club (Kenostodists) with a graduation certificate, Platinum RVT royalties, and Ambassador referral benefits. Details are on the Wealth Builder and Graduate Club pages at kenostodblockchain.com.`
            },
            {
                keys: ['utl', 'universal token', 'fee collector'],
                answer: `UTL is Kenostod's Universal Token Layer — swap infrastructure with a built-in fee collector that routes a small fee from each swap to stakers and the ecosystem treasury. It's part of how the Sovereign Economy sustains itself. See the UTL pages on kenostodblockchain.com for current details.`
            },
            {
                keys: ['reversal', 'reverse', 'undo', 'refund', 'mistake'],
                answer: `Kenostod's Transaction Reversal System gives a 5-minute window to reverse a transaction made in error — a safety net most blockchains don't offer. Within 5 minutes of sending, use the "Reverse Transaction" feature. After the window closes, transactions are final, so always double-check the recipient address before sending.`
            },
            {
                keys: ['wallet', 'private key', 'seed', 'create account', 'sign up', 'register', 'join'],
                answer: `To get started, create your account and wallet through the Wallet section on kenostodblockchain.com, then save your private key/seed phrase somewhere safe and offline.\n\nCritical safety rule: NEVER share your private key or seed phrase with anyone — no support agent, including me, will ever ask for it. Anyone who asks is trying to steal your funds.`
            }
        ];

        for (const topic of topics) {
            if (topic.keys.some(k => q.includes(k))) return topic.answer;
        }

        if (/^(hi|hello|hey)\b/.test(q.trim()) || q.includes('help') || q.includes('contact')) {
            return `Hello, and welcome to Kenostod Blockchain Academy! I can help with:\n\n• The Sovereign Economy and its three tokens (KENO, SHIELD, QCT)\n• Courses and the earn-to-learn Wealth Builder program\n• RVT royalties and PoRV mining\n• Flash Arbitrage Loans (FAL) and the Transaction Reversal System\n• Graduate Club and getting started\n\nWhat would you like to know?`;
        }

        return `Thanks for asking! I don't have a verified answer for that specific question here, and I'd rather point you to the source than guess.\n\nYou can explore courses, the Sovereign Economy, Wealth Builder, and Graduate Club right here on kenostodblockchain.com — or ask me about KENO, SHIELD, QCT, RVT royalties, PoRV mining, Flash Arbitrage Loans, or how earn-to-learn works.`;
    }
}

module.exports = AISupport;
