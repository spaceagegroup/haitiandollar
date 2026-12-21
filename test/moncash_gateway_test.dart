import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:haitiandollar/models/wallet_state.dart';
import 'package:haitiandollar/services/moncash_gateway_service.dart';
import 'package:haitiandollar/services/settlement_sound.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SettlementSound.instance.playOverride = () async {};
  });

  tearDown(() {
    SettlementSound.instance.playOverride = null;
  });

  group('MoncashGatewayService Tests', () {
    test('createDeposit parses HTTP 200 response correctly', () async {
      final mockClient = MockClient((request) async {
        expect(request.url.path, '/api/v1/deposits/create');
        expect(request.headers['x-api-key'], 'secret-key');
        expect(request.headers['Idempotency-Key'], 'idem-1');
        return http.Response(
          jsonEncode({
            'orderId': 'HTD-DEP-999',
            'htdAmount': 100.0,
            'htgAmount': 500,
            'redirectUrl': 'https://sandbox.moncashbutton.digicelgroup.com/pay?token=xyz',
            'paymentToken': 'xyz',
            'simulated': false,
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      });

      final service = MoncashGatewayService(
        baseUrl: 'http://localhost:4000',
        apiKey: 'secret-key',
        httpClient: mockClient,
      );

      final result = await service.createDeposit(
        htdAmount: 100.0,
        idempotencyKey: 'idem-1',
      );
      expect(result.orderId, 'HTD-DEP-999');
      expect(result.htdAmount, 100.0);
      expect(result.htgAmount, 500);
      expect(result.isSimulated, isFalse);
    });

    test('createCashOut parses HTTP 200 response correctly', () async {
      final mockClient = MockClient((request) async {
        expect(request.url.path, '/api/v1/withdrawals/create');
        return http.Response(
          jsonEncode({
            'withdrawalId': 'HTD-WTH-555',
            'htdAmount': 50.0,
            'netHtg': 242,
            'feeHtg': 7.5,
            'moncashTxId': 'MC-TXN-REAL-777',
            'simulated': false,
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      });

      final service = MoncashGatewayService(
        baseUrl: 'http://localhost:4000',
        httpClient: mockClient,
      );

      final result = await service.createCashOut(htdAmount: 50.0, phone: '37000000');
      expect(result.withdrawalId, 'HTD-WTH-555');
      expect(result.moncashTxId, 'MC-TXN-REAL-777');
      expect(result.netHtg, 242);
      expect(result.isSimulated, isFalse);
    });

    test('falls back gracefully to offline simulation if network fails', () async {
      final failingClient = MockClient((request) async {
        throw Exception('Connection refused');
      });

      final service = MoncashGatewayService(
        baseUrl: 'http://localhost:4000',
        httpClient: failingClient,
      );

      final dep = await service.createDeposit(htdAmount: 20.0);
      expect(dep.isSimulated, isTrue);
      expect(dep.htgAmount, 100);

      final wth = await service.createCashOut(htdAmount: 20.0, phone: '37000000');
      expect(wth.isSimulated, isTrue);
      expect(wth.netHtg, 97); // 100 HTG - 3%
    });

    test('WalletState buyViaMonCash and sellViaMonCash route through gateway and update ledger', () async {
      final mockClient = MockClient((request) async {
        if (request.url.path == '/api/v1/deposits/create') {
          return http.Response(
            jsonEncode({
              'orderId': 'HTD-DEP-TEST-1',
              'htdAmount': 40.0,
              'htgAmount': 200,
              'redirectUrl': 'https://sandbox.moncashbutton.digicelgroup.com/pay?token=abc',
              'paymentToken': 'abc',
              'simulated': true,
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response(
          jsonEncode({
            'withdrawalId': 'HTD-WTH-TEST-1',
            'htdAmount': 20.0,
            'netHtg': 97,
            'feeHtg': 3.0,
            'moncashTxId': 'MC-TXN-TEST-99',
            'simulated': true,
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      });

      final gateway = MoncashGatewayService(
        baseUrl: 'http://localhost:4000',
        httpClient: mockClient,
      );
      final wallet = WalletState(openingBalance: 100.0, moncashGateway: gateway);
      expect(wallet.hasMoncashGateway, isTrue);

      final buyReceipt = await wallet.buyViaMonCash(40.0);
      expect(wallet.balance, 140.0);
      expect(buyReceipt.txHash, 'HTD-DEP-TEST-1');

      final sellReceipt = await wallet.sellViaMonCash(htdAmount: 20.0, msisdn: '37123456');
      expect(wallet.balance, 120.0);
      expect(sellReceipt.txHash, 'MC-TXN-TEST-99');
      expect(sellReceipt.feeHtd, closeTo(0.6, 1e-9));
      expect(wallet.ledger.length, 2);
    });
  });
}
