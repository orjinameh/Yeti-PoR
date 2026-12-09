// Airlock tests: what the time-locked gates change, shown side by side with the rules they replaced.
// The logs and scores come from lib/engine.ts through the generated airlock_vectors module (npm run vectors:airlock).
//
//   before_airlocks_a_presolved_log_takes_the_day         the exploit: pre-solve from the public seed, win the day
//   after_airlocks_a_presolved_log_cannot_claim_its_plan  the same attacker, now holding airlock 0, is refused
//   live_run_wins_trophy_hindsight_run_is_ranked_apart    live vs hindsight, boards, receipts, trophy
#[test_only]
module proof_of_run::airlock_tests;

use proof_of_run::airlock_vectors as v;
use proof_of_run::proof_of_run as por;
use sui::clock::{Self, Clock};
use sui::random::{Self, Random};
use sui::test_scenario as ts;

const A: address = @0xA;
const B: address = @0xB;
const C: address = @0xC;
const DAY_MS: u64 = 86400000;
const GATE_MS: u64 = 100000;

fun t0(): u64 { v::day() * DAY_MS + 1000 }

fun begin(): ts::Scenario {
    let mut sc = ts::begin(A);
    por::init_for_testing(sc.ctx());
    sc
}

fun at(sc: &mut ts::Scenario, ms: u64): Clock {
    let mut c = clock::create_for_testing(sc.ctx());
    c.set_for_testing(ms);
    c
}

/// `who` starts the day's daily run at time `ms` (the first start cycles airlock 0 with the vector's e0).
fun start(sc: &mut ts::Scenario, who: address, ms: u64) {
    sc.next_tx(who);
    let mut reg = sc.take_shared<por::Registry>();
    let clk = at(sc, ms);
    por::start_daily_for_testing(&mut reg, &clk, v::e0(), sc.ctx());
    clk.destroy_for_testing();
    ts::return_shared(reg);
}

fun open_raw(sc: &mut ts::Scenario, who: address, ms: u64, day: u64, k: u64, entropy: u64) {
    sc.next_tx(who);
    let mut reg = sc.take_shared<por::Registry>();
    let clk = at(sc, ms);
    por::open_gate_for_testing(&mut reg, &clk, day, k, entropy, sc.ctx());
    clk.destroy_for_testing();
    ts::return_shared(reg);
}

/// Cycles airlock k (k <= 6) with the vector's entropy for it.
fun open(sc: &mut ts::Scenario, who: address, ms: u64, k: u64) {
    let g = v::gates();
    open_raw(sc, who, ms, v::day(), k, g[k - 1]);
}

fun submit(sc: &mut ts::Scenario, who: address, js: vector<u16>, ss: vector<u16>, claimed: u64) {
    sc.next_tx(who);
    let mut board = sc.take_shared<por::Leaderboard>();
    let mut reg = sc.take_shared<por::Registry>();
    let run = sc.take_from_sender<por::Run>();
    por::submit_for_testing(&mut board, &mut reg, run, js, ss, claimed, sc.ctx());
    ts::return_shared(board);
    ts::return_shared(reg);
}

fun submit_legacy(sc: &mut ts::Scenario, who: address, js: vector<u16>, ss: vector<u16>, claimed: u64) {
    sc.next_tx(who);
    let mut board = sc.take_shared<por::Leaderboard>();
    let mut reg = sc.take_shared<por::Registry>();
    let run = sc.take_from_sender<por::Run>();
    por::submit_legacy_for_testing(&mut board, &mut reg, run, js, ss, claimed, sc.ctx());
    ts::return_shared(board);
    ts::return_shared(reg);
}

fun finalize(sc: &mut ts::Scenario, who: address, day: u64) {
    sc.next_tx(who);
    let mut reg = sc.take_shared<por::Registry>();
    let clk = at(sc, (day + 1) * DAY_MS);
    por::finalize_for_testing(&mut reg, &clk, day, sc.ctx());
    clk.destroy_for_testing();
    ts::return_shared(reg);
}

// ---------------------------------------------------------------------------------------------------------------
// BEFORE: the daily seed is a public formula, so the whole day can be solved offline and submitted at 00:00:01.
// ---------------------------------------------------------------------------------------------------------------

#[test]
fun before_airlocks_a_presolved_log_takes_the_day() {
    let mut sc = begin();
    let day = v::day();
    // The sniper (A) and an honest player (B) both start the day under the old rules: public seed, nothing to wait for.
    sc.next_tx(A);
    por::legacy_daily_run_for_testing(day, sc.ctx());
    sc.next_tx(B);
    por::legacy_daily_run_for_testing(day, sc.ctx());

    // The sniper computed this log days ago from daily_seed(day) alone. All seven segments are accepted at once.
    let sj = v::sniper_before_j();
    let ss = v::sniper_before_s();
    let mut i = 0;
    while (i < sj.length()) {
        let claimed = if (i == sj.length() - 1) v::sniper_before_score() else 0;
        submit_legacy(&mut sc, A, sj[i], ss[i], claimed);
        i = i + 1;
    };
    // B plays honestly and gets recaptured early.
    let none = vector<u16>[];
    let idle = por::replay(v::base_seed(), &none, &none);
    submit_legacy(&mut sc, B, vector[], vector[], idle);

    sc.next_tx(A);
    {
        let reg = sc.take_shared<por::Registry>();
        assert!(por::day_scores(&reg, day, true) == vector[v::sniper_before_score(), idle]);
        ts::return_shared(reg);
    };
    finalize(&mut sc, B, day);
    sc.next_tx(A);
    // The pre-solved log took the whole day, the trophy included.
    assert!(ts::has_most_recent_for_address<por::Trophy>(A));
    sc.end();
}

// ---------------------------------------------------------------------------------------------------------------
// AFTER: the same attacker. It has even started the day (so it knows airlock 0 and the world seed), but airlock 1 does
// not exist yet, so everything it planned beyond segment 0 is a guess about a world that has not been written.
// ---------------------------------------------------------------------------------------------------------------

#[test, expected_failure(abort_code = 2)] // E_SCORE_MISMATCH
fun after_airlocks_a_presolved_log_cannot_claim_its_plan() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    let sj = v::sniper_after_j();
    let ss = v::sniper_after_s();
    submit(&mut sc, A, sj[0], ss[0], 0); // segment 0 is public: nothing re-keys it
    open(&mut sc, A, t0 + GATE_MS, 1); // the first airlock cycles ...
    // ... and the world that follows is not the one the sniper planned for. It claims its offline score and is refused.
    submit(&mut sc, A, sj[1], ss[1], v::sniper_after_planned());
    sc.end();
}

#[test]
fun after_airlocks_the_real_world_gives_the_sniper_what_it_earned() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    let sj = v::sniper_after_j();
    let ss = v::sniper_after_s();
    submit(&mut sc, A, sj[0], ss[0], 0);
    open(&mut sc, A, t0 + GATE_MS, 1);
    // Claiming what the chain actually computes is accepted: a fraction of the planned score.
    submit(&mut sc, A, sj[1], ss[1], v::sniper_after_real());
    assert!(v::sniper_after_real() + 10000 < v::sniper_after_planned());
    sc.next_tx(A);
    {
        let r = sc.take_from_address<por::Receipt>(A);
        assert!(por::receipt_score(&r) == v::sniper_after_real());
        ts::return_to_address(A, r);
    };
    sc.end();
}

#[test, expected_failure(abort_code = 10)] // E_GATE_CLOSED
fun a_segment_cannot_be_committed_before_its_airlock_exists() {
    let mut sc = begin();
    start(&mut sc, A, t0());
    let hj = v::hindsight_j();
    let hs = v::hindsight_s();
    submit(&mut sc, A, hj[0], hs[0], 0);
    submit(&mut sc, A, hj[1], hs[1], 0); // needs airlock 1, which nobody has cycled
    sc.end();
}

// ---------------------------------------------------------------------------------------------------------------
// Live vs hindsight.
// ---------------------------------------------------------------------------------------------------------------

#[test]
fun live_run_wins_trophy_hindsight_run_is_ranked_apart() {
    let mut sc = begin();
    let t0 = t0();
    let day = v::day();
    start(&mut sc, A, t0);
    start(&mut sc, B, t0 + 10); // (the test clock advances 1 ms per transaction and must never go backwards)

    // A plays live: every segment is committed before the airlock after it is cycled.
    let lj = v::live_j();
    let ls = v::live_s();
    submit(&mut sc, A, lj[0], ls[0], 0);
    open(&mut sc, A, t0 + GATE_MS, 1);
    submit(&mut sc, A, lj[1], ls[1], 0);
    open(&mut sc, A, t0 + 2 * GATE_MS, 2);
    submit(&mut sc, A, lj[2], ls[2], v::live_score()); // recaptured in segment 2, airlock 3 is still sealed

    // Somebody else pushes the frontier of the world on.
    open(&mut sc, C, t0 + 3 * GATE_MS, 3);
    open(&mut sc, C, t0 + 4 * GATE_MS, 4);

    // B plays the same world, further than A, with every airlock he needs (and the one after) already open.
    let hj = v::hindsight_j();
    let hs = v::hindsight_s();
    submit(&mut sc, B, hj[0], hs[0], 0);
    submit(&mut sc, B, hj[1], hs[1], 0);
    submit(&mut sc, B, hj[2], hs[2], 0);
    submit(&mut sc, B, hj[3], hs[3], v::hindsight_score());
    assert!(v::hindsight_score() > v::live_score());

    sc.next_tx(A);
    {
        let r = sc.take_from_address<por::Receipt>(A);
        assert!(por::receipt_live(&r));
        assert!(por::receipt_score(&r) == v::live_score());
        ts::return_to_address(A, r);
        let r = sc.take_from_address<por::Receipt>(B);
        assert!(!por::receipt_live(&r));
        assert!(por::receipt_score(&r) == v::hindsight_score());
        ts::return_to_address(B, r);
    };
    {
        let reg = sc.take_shared<por::Registry>();
        // Two boards: the live one competes for the trophy, hindsight is listed on its own.
        assert!(por::day_scores(&reg, day, true) == vector[v::live_score()]);
        assert!(por::day_scores(&reg, day, false) == vector[v::hindsight_score()]);
        // A ghost carries the entropy of the airlocks it crossed, so it replays without reading the chain again.
        let g = v::gates();
        assert!(por::ghost_gates(&reg, day, A) == vector[(g[0] as u32), (g[1] as u32)]);
        assert!(por::ghost_gates(&reg, day, B) == vector[(g[0] as u32), (g[1] as u32), (g[2] as u32)]);
        ts::return_shared(reg);
    };

    finalize(&mut sc, C, day);
    sc.next_tx(A);
    // B scored more, but only the live run can win the day.
    assert!(ts::has_most_recent_for_address<por::Trophy>(A));
    assert!(!ts::has_most_recent_for_address<por::Trophy>(B));
    {
        let reg = sc.take_shared<por::Registry>();
        assert!(por::season_points(&reg, A) == 5);
        assert!(por::season_points(&reg, B) == 0);
        ts::return_shared(reg);
    };
    sc.end();
}

#[test, expected_failure(abort_code = 5)] // E_NO_DAY: no live run, so no champion
fun a_day_with_only_hindsight_runs_has_no_champion() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, B, t0);
    open(&mut sc, C, t0 + GATE_MS, 1);
    open(&mut sc, C, t0 + 2 * GATE_MS, 2);
    open(&mut sc, C, t0 + 3 * GATE_MS, 3);
    open(&mut sc, C, t0 + 4 * GATE_MS, 4);
    let hj = v::hindsight_j();
    let hs = v::hindsight_s();
    submit(&mut sc, B, hj[0], hs[0], 0);
    submit(&mut sc, B, hj[1], hs[1], 0);
    submit(&mut sc, B, hj[2], hs[2], 0);
    submit(&mut sc, B, hj[3], hs[3], v::hindsight_score());
    finalize(&mut sc, B, v::day());
    sc.end();
}

#[test]
fun a_free_run_never_meets_an_airlock() {
    let mut sc = begin();
    sc.next_tx(A);
    por::free_run_for_testing(42, sc.ctx());
    submit(&mut sc, A, vector[], vector[], 2646); // vector_idle_seed_42
    sc.next_tx(A);
    {
        let r = sc.take_from_address<por::Receipt>(A);
        assert!(por::receipt_score(&r) == 2646);
        assert!(!por::receipt_live(&r)); // liveness is a property of daily worlds only
        ts::return_to_address(A, r);
    };
    sc.end();
}

// ---------------------------------------------------------------------------------------------------------------
// The time lock.
// ---------------------------------------------------------------------------------------------------------------

#[test, expected_failure(abort_code = 11)] // E_GATE_EARLY
fun an_airlock_cannot_cycle_early() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open(&mut sc, A, t0 + GATE_MS - 1, 1);
    sc.end();
}

#[test, expected_failure(abort_code = 14)] // E_GATE_ORDER
fun airlocks_cannot_be_skipped() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open_raw(&mut sc, A, t0 + 10 * GATE_MS, v::day(), 2, 7);
    sc.end();
}

#[test, expected_failure(abort_code = 12)] // E_GATE_OPEN
fun an_airlock_cycles_once() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open(&mut sc, A, t0 + GATE_MS, 1);
    open(&mut sc, B, t0 + 2 * GATE_MS, 1);
    sc.end();
}

#[test, expected_failure(abort_code = 13)] // E_GATE_RANGE: tomorrow's world cannot be pre-opened
fun no_airlocks_for_a_day_that_has_not_started() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open_raw(&mut sc, A, t0 + GATE_MS, v::day() + 1, 1, 7);
    sc.end();
}

#[test, expected_failure(abort_code = 13)] // E_GATE_RANGE: airlock 0 belongs to the first run of the day
fun airlock_zero_cannot_be_cycled_by_hand() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open_raw(&mut sc, A, t0 + GATE_MS, v::day(), 0, 7);
    sc.end();
}

#[test, expected_failure(abort_code = 13)] // E_GATE_RANGE: the exit seal is the last airlock
fun no_airlock_beyond_the_exit_seal() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    open_raw(&mut sc, A, t0 + 100 * GATE_MS, v::day(), 61, 7);
    sc.end();
}

#[test]
fun all_sixty_airlocks_cycle_in_order_and_the_exit_seal_is_last() {
    let mut sc = begin();
    let t0 = t0();
    start(&mut sc, A, t0);
    let mut k = 1;
    while (k <= 60) {
        open_raw(&mut sc, A, t0 + k * GATE_MS, v::day(), k, k * 1000);
        k = k + 1;
    };
    sc.next_tx(A);
    {
        let reg = sc.take_shared<por::Registry>();
        assert!(por::gate_is_open(&reg, v::day(), 0));
        assert!(por::gate_is_open(&reg, v::day(), 60));
        assert!(por::gate_entropy_for_testing(&reg, v::day(), 7) == 7000);
        ts::return_shared(reg);
    };
    // The schedule is tight but satisfiable: airlock k cycles exactly k intervals after airlock 0. A run to the cap plays
    // segments 0..59, so it needs airlocks 1..59 and cannot be committed in less than 59 * GATE_MS of chain time. Airlock 60
    // is the exit seal: it is never needed to play, it only exists so that run can be tested for liveness.
    sc.end();
}

// ---------------------------------------------------------------------------------------------------------------
// The entropy really comes from sui::random.
// ---------------------------------------------------------------------------------------------------------------

#[test]
fun entropy_comes_from_sui_random() {
    let mut sc = begin();
    sc.next_tx(@0x0);
    random::create_for_testing(sc.ctx());
    sc.next_tx(@0x0);
    {
        let mut r = sc.take_shared<Random>();
        r.update_randomness_state_for_testing(0, x"1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F", sc.ctx());
        ts::return_shared(r);
    };
    let t0 = t0();
    sc.next_tx(A);
    {
        let mut reg = sc.take_shared<por::Registry>();
        let r = sc.take_shared<Random>();
        let clk = at(&mut sc, t0);
        por::start_daily_run_for_testing(&mut reg, &clk, &r, sc.ctx());
        clk.destroy_for_testing();
        assert!(por::gate_is_open(&reg, v::day(), 0));
        assert!(!por::gate_is_open(&reg, v::day(), 1));
        ts::return_shared(r);
        ts::return_shared(reg);
    };
    sc.next_tx(B);
    {
        let mut reg = sc.take_shared<por::Registry>();
        let r = sc.take_shared<Random>();
        let clk = at(&mut sc, t0 + GATE_MS);
        por::open_gate_with_random_for_testing(&mut reg, &clk, &r, v::day(), 1, sc.ctx());
        clk.destroy_for_testing();
        assert!(por::gate_is_open(&reg, v::day(), 1));
        assert!(por::gate_entropy_for_testing(&reg, v::day(), 1) < 2147483648);
        ts::return_shared(r);
        ts::return_shared(reg);
    };
    // A got a Run out of it
    sc.next_tx(A);
    {
        let run = sc.take_from_sender<por::Run>();
        sc.return_to_sender(run);
    };
    sc.end();
}

// ---------------------------------------------------------------------------------------------------------------
// Ghost cap: a flawless 3-hour run is ~8,000 inputs, which the old 8,000 cap silently refused to keep.
// ---------------------------------------------------------------------------------------------------------------

fun ticks(n: u64): vector<u32> {
    let mut out = vector<u32>[];
    let mut i = 0;
    while (i < n) {
        out.push_back(i as u32);
        i = i + 1;
    };
    out
}

#[test]
fun a_flawless_three_hour_ghost_is_kept() {
    let mut sc = begin();
    sc.next_tx(A);
    {
        let mut reg = sc.take_shared<por::Registry>();
        por::store_ghost_for_testing(&mut reg, 1, A, ticks(4200), ticks(4200)); // 8,400 inputs: dropped before
        assert!(por::has_ghost(&reg, 1, A));
        ts::return_shared(reg);
    };
    sc.end();
}

#[test]
fun an_absurd_log_is_still_not_stored() {
    let mut sc = begin();
    sc.next_tx(A);
    {
        let mut reg = sc.take_shared<por::Registry>();
        por::store_ghost_for_testing(&mut reg, 1, A, ticks(12100), ticks(12100)); // 24,200 inputs
        assert!(!por::has_ghost(&reg, 1, A));
        ts::return_shared(reg);
    };
    sc.end();
}
