use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

struct Fixture {
    env: Env,
    id: Address,
    token: Address,
    subscriber: Address,
    merchant: Address,
}

fn fixture(periods_funded_units: i128) -> Fixture {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = sac.address();
    let id = env.register(OrbitPay, (token.clone(),));
    let subscriber = Address::generate(&env);
    let merchant = Address::generate(&env);
    if periods_funded_units > 0 {
        StellarAssetClient::new(&env, &token).mint(&subscriber, &periods_funded_units);
    }
    Fixture { env, id, token, subscriber, merchant }
}

fn advance(env: &Env, ledgers: u32) {
    env.ledger().set_sequence_number(env.ledger().sequence() + ledgers);
}

#[test]
fn escrow_holds_the_full_prepayment() {
    let f = fixture(1_000);
    let client = OrbitPayClient::new(&f.env, &f.id);
    let before = TokenClient::new(&f.env, &f.token).balance(&f.subscriber);

    let plan = client.subscribe(&f.subscriber, &f.merchant, &100, &10, &3);

    assert_eq!(plan.remaining, 3);
    assert_eq!(plan.pulled, 0);
    assert_eq!(plan.status, Status::Active);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.subscriber), before - 300);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.id), 300);
    assert_eq!(client.escrow(&f.subscriber, &f.merchant), 300);
}

#[test]
fn merchant_pull_waits_for_the_period() {
    let f = fixture(1_000);
    let client = OrbitPayClient::new(&f.env, &f.id);
    client.subscribe(&f.subscriber, &f.merchant, &100, &10, &3);

    // one ledger before the period elapses: the contract must refuse
    advance(&f.env, 9);
    assert!(client.try_pull(&f.subscriber, &f.merchant).is_err());

    advance(&f.env, 1);
    let paid = client.pull(&f.subscriber, &f.merchant);

    assert_eq!(paid, 100);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.merchant), 100);
    assert_eq!(client.escrow(&f.subscriber, &f.merchant), 200);
}

#[test]
fn paying_out_every_period_completes_the_plan() {
    let f = fixture(1_000);
    let client = OrbitPayClient::new(&f.env, &f.id);
    client.subscribe(&f.subscriber, &f.merchant, &100, &10, &3);

    for _ in 0..3 {
        advance(&f.env, 10);
        client.pull(&f.subscriber, &f.merchant);
    }

    let plan = client.plan(&f.subscriber, &f.merchant).unwrap();
    assert_eq!(plan.status, Status::Completed);
    assert_eq!(plan.remaining, 0);
    assert_eq!(plan.pulled, 300);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.merchant), 300);
    assert_eq!(client.escrow(&f.subscriber, &f.merchant), 0);
    // nothing left to pull
    advance(&f.env, 10);
    assert!(client.try_pull(&f.subscriber, &f.merchant).is_err());
}

#[test]
fn subscriber_cancels_and_gets_unpaid_periods_back() {
    let f = fixture(1_000);
    let client = OrbitPayClient::new(&f.env, &f.id);
    client.subscribe(&f.subscriber, &f.merchant, &100, &10, &3);
    advance(&f.env, 10);
    client.pull(&f.subscriber, &f.merchant);

    let refund = client.cancel(&f.subscriber, &f.merchant);

    assert_eq!(refund, 200);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.subscriber), 900);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.merchant), 100);
    assert_eq!(client.escrow(&f.subscriber, &f.merchant), 0);
    let plan = client.plan(&f.subscriber, &f.merchant).unwrap();
    assert_eq!(plan.status, Status::Cancelled);
    assert!(client.try_pull(&f.subscriber, &f.merchant).is_err());
    assert!(client.try_cancel(&f.subscriber, &f.merchant).is_err());
}

#[test]
fn bad_parameters_and_duplicate_plans_are_rejected() {
    let f = fixture(1_000);
    let client = OrbitPayClient::new(&f.env, &f.id);

    assert!(client.try_subscribe(&f.subscriber, &f.merchant, &0, &10, &3).is_err());
    assert!(client.try_subscribe(&f.subscriber, &f.merchant, &100, &0, &3).is_err());
    assert!(client.try_subscribe(&f.subscriber, &f.merchant, &100, &10, &0).is_err());
    assert!(client.try_subscribe(&f.subscriber, &f.merchant, &100, &10, &1_001).is_err());

    client.subscribe(&f.subscriber, &f.merchant, &100, &10, &3);
    assert!(client.try_subscribe(&f.subscriber, &f.merchant, &100, &10, &3).is_err());
    // a second pair of parties is independent
    let other = Address::generate(&f.env);
    StellarAssetClient::new(&f.env, &f.token).mint(&other, &1_000);
    client.subscribe(&other, &f.merchant, &50, &10, &2);
    assert_eq!(client.escrow(&other, &f.merchant), 100);
}

#[test]
fn undeployed_plan_reads_are_safe() {
    let f = fixture(0);
    let client = OrbitPayClient::new(&f.env, &f.id);
    assert!(client.plan(&f.subscriber, &f.merchant).is_none());
    assert_eq!(client.escrow(&f.subscriber, &f.merchant), 0);
    assert!(client.try_pull(&f.subscriber, &f.merchant).is_err());
}
