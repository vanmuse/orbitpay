#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token::TokenClient, Address, Env,
};

/// Storage keys. Plans are keyed by the (subscriber, merchant) pair so that a
/// merchant can never touch a subscriber's other agreements.
#[contracttype]
pub enum DataKey {
    Token,
    Plan(Address, Address),
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Active = 0,
    Cancelled = 1,
    Completed = 2,
}

/// A recurring payment agreement, prepaid in full by the subscriber.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub subscriber: Address,
    pub merchant: Address,
    /// Amount owed to the merchant every period.
    pub amount: i128,
    /// Cadence, measured in ledgers (the only clock available on-chain).
    pub period_ledgers: u32,
    /// Earliest ledger at which the next charge is allowed.
    pub next_ledger: u32,
    /// Periods still owed.
    pub remaining: u32,
    /// Total already paid out to the merchant.
    pub pulled: i128,
    pub status: Status,
}

/// Emitted when a subscriber opens a plan and the prepayment lands in escrow.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Subscribed {
    #[topic]
    pub subscriber: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub period_ledgers: u32,
    pub periods: u32,
}

/// Emitted on every merchant charge; `remaining` is the periods left afterwards.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pulled {
    #[topic]
    pub subscriber: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub remaining: u32,
}

/// Emitted when a subscriber exits and gets the unpaid periods back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub subscriber: Address,
    #[topic]
    pub merchant: Address,
    pub refund: i128,
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// amount, period_ledgers or periods was zero, or amount was negative.
    BadParams = 1,
    /// A plan already exists for this (subscriber, merchant) pair.
    PlanExists = 2,
    /// No plan exists for this (subscriber, merchant) pair.
    NoPlan = 3,
    /// The plan is not active (already cancelled or fully paid out).
    NotActive = 4,
    /// Called before the current period elapsed.
    TooEarly = 5,
    MathOverflow = 6,
    /// periods exceeded MAX_PERIODS.
    PeriodCapExceeded = 7,
}

/// Upper bound on a plan's length, so a single charge can never overflow i128.
const MAX_PERIODS: u32 = 1_000;
/// Stellar closes a ledger roughly every 5 seconds, so a day is ~17,280 ledgers.
const DAY_LEDGERS: u32 = 17_280;

#[contract]
pub struct OrbitPay;

#[contractimpl]
impl OrbitPay {
    /// Runs once at deploy time and pins the settlement asset (XLM's Stellar
    /// Asset Contract, or any SEP-41 token). Immutable afterwards, which keeps
    /// the promise made to subscribers honest.
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().extend_ttl(100_000, 200_000);
    }

    /// The asset this escrow settles in.
    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    /// Ledgers in a day, exposed so clients can talk in days, not ledgers.
    pub fn day_ledgers(_env: Env) -> u32 {
        DAY_LEDGERS
    }

    /// Subscriber prepays `amount * periods` into the contract and opens a plan.
    /// Charging the subscriber once, up front, is what makes every later charge
    /// the merchant's own single-signature transaction: no stored card, no
    /// off-chain job, no subscriber key anywhere near the merchant.
    pub fn subscribe(
        env: Env,
        subscriber: Address,
        merchant: Address,
        amount: i128,
        period_ledgers: u32,
        periods: u32,
    ) -> Plan {
        subscriber.require_auth();
        if amount <= 0 || period_ledgers == 0 || periods == 0 {
            panic_with_error!(&env, Error::BadParams);
        }
        if periods > MAX_PERIODS {
            panic_with_error!(&env, Error::PeriodCapExceeded);
        }

        let key = DataKey::Plan(subscriber.clone(), merchant.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::PlanExists);
        }

        let total = amount
            .checked_mul(periods as i128)
            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow));

        TokenClient::new(&env, &Self::token(env.clone())).transfer(
            &subscriber,
            &env.current_contract_address(),
            &total,
        );

        let now = env.ledger().sequence();
        let plan = Plan {
            subscriber: subscriber.clone(),
            merchant: merchant.clone(),
            amount,
            period_ledgers,
            next_ledger: now + period_ledgers,
            remaining: periods,
            pulled: 0,
            status: Status::Active,
        };
        env.storage().persistent().set(&key, &plan);
        env.storage().persistent().extend_ttl(&key, 100_000, 200_000);

        Subscribed {
            subscriber,
            merchant,
            amount,
            period_ledgers,
            periods,
        }
        .publish(&env);
        plan
    }

    /// Merchant charges one period. Callable by anyone the merchant names, and
    /// it always pays the merchant stored in the plan, never a caller-supplied
    /// address, so a stray call can't redirect funds.
    pub fn pull(env: Env, subscriber: Address, merchant: Address) -> i128 {
        merchant.require_auth();

        let key = DataKey::Plan(subscriber.clone(), merchant.clone());
        let mut plan: Plan = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPlan));

        if plan.status != Status::Active {
            panic_with_error!(&env, Error::NotActive);
        }

        let now = env.ledger().sequence();
        if now < plan.next_ledger {
            panic_with_error!(&env, Error::TooEarly);
        }

        TokenClient::new(&env, &Self::token(env.clone())).transfer(
            &env.current_contract_address(),
            &merchant,
            &plan.amount,
        );

        plan.pulled = plan
            .pulled
            .checked_add(plan.amount)
            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow));
        plan.remaining -= 1;
        plan.next_ledger = now + plan.period_ledgers;
        if plan.remaining == 0 {
            plan.status = Status::Completed;
        }

        env.storage().persistent().set(&key, &plan);
        env.storage().persistent().extend_ttl(&key, 100_000, 200_000);

        Pulled {
            subscriber,
            merchant,
            amount: plan.amount,
            remaining: plan.remaining,
        }
        .publish(&env);
        plan.amount
    }

    /// Subscriber exits whenever it likes and gets every unpaid period back.
    pub fn cancel(env: Env, subscriber: Address, merchant: Address) -> i128 {
        subscriber.require_auth();

        let key = DataKey::Plan(subscriber.clone(), merchant.clone());
        let mut plan: Plan = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPlan));

        if plan.status != Status::Active {
            panic_with_error!(&env, Error::NotActive);
        }

        let refund = plan
            .amount
            .checked_mul(plan.remaining as i128)
            .unwrap_or_else(|| panic_with_error!(&env, Error::MathOverflow));

        if refund > 0 {
            TokenClient::new(&env, &Self::token(env.clone())).transfer(
                &env.current_contract_address(),
                &subscriber,
                &refund,
            );
        }

        plan.remaining = 0;
        plan.status = Status::Cancelled;
        env.storage().persistent().set(&key, &plan);
        env.storage().persistent().extend_ttl(&key, 100_000, 200_000);

        Cancelled {
            subscriber,
            merchant,
            refund,
        }
        .publish(&env);
        refund
    }

    /// Public read: any wallet, explorer or dapp can show a plan without auth.
    pub fn plan(env: Env, subscriber: Address, merchant: Address) -> Option<Plan> {
        env.storage()
            .persistent()
            .get(&DataKey::Plan(subscriber, merchant))
    }

    /// Units still held in escrow for one plan (0 once paid out or refunded).
    pub fn escrow(env: Env, subscriber: Address, merchant: Address) -> i128 {
        match Self::plan(env.clone(), subscriber, merchant) {
            Some(p) if p.status == Status::Active => p.amount * p.remaining as i128,
            _ => 0,
        }
    }
}

#[cfg(test)]
mod test;
