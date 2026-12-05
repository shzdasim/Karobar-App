import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:orderbooker/models.dart';
import 'package:orderbooker/services/api_contract.dart';
import 'package:orderbooker/services/booker_api_client.dart';
import 'package:orderbooker/services/booker_http.dart';
import 'package:orderbooker/services/catalogue_repository.dart';
import 'package:orderbooker/services/shops_repository.dart';
import 'package:orderbooker/services/sync_store.dart';
import 'package:orderbooker/state/app_state.dart';

const _token = '7|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

Map<String, dynamic> _productJson({
  required int id,
  required String name,
  String code = 'CODE-1',
  String barcode = 'BAR-1',
  String formulation = '',
  String category = 'Tablets',
  int? categoryId = 1,
  String brand = 'BrandA',
  int? brandId = 1,
  int packSize = 10,
  double? packPrice = 100,
  String priceSource = 'wholesale',
  int availableUnits = 100,
  int availablePacks = 10,
  String stockAsOf = '2026-12-05T10:00:00Z',
}) =>
    {
      'id': id,
      'name': name,
      'product_code': code,
      'barcode': barcode,
      'formulation': formulation,
      'category': categoryId == null && category.isEmpty
          ? null
          : {'id': categoryId, 'name': category},
      'brand': brandId == null && brand.isEmpty
          ? null
          : {'id': brandId, 'name': brand},
      'pack_size': packSize,
      'pack_price': packPrice,
      'price_source': priceSource,
      'available_units': availableUnits,
      'available_packs': availablePacks,
      'stock_as_of': stockAsOf,
      'image': null,
      'updated_at': '2026-12-04 06:29:13',
    };

String _pageJson(List<Map<String, dynamic>> rows,
    {required int page,
    required int lastPage,
    required int total,
    int perPage = 100}) {
  return jsonEncode({
    'data': rows,
    'links': {},
    // Real server shape (Laravel-flat): pagination fields are top-level.
    'current_page': page,
    'last_page': lastPage,
    'per_page': perPage,
    'total': total,
    'stock_as_of': '2026-12-05T10:00:00Z',
    'catalogue_version': '3:2026-12-04 06:29:13',
  });
}

Map<String, dynamic> _shopJson({
  required int id,
  required String name,
  String status = 'active',
  double? latitude,
  double? longitude,
  String phone = '0301-1112233',
  String address = 'Saddar',
}) =>
    {
      'id': id,
      'name': name,
      'phone': phone,
      'address': address,
      'latitude': latitude,
      'longitude': longitude,
      'status': status,
      'assigned_at': '2026-12-05 09:00:00',
      'last_order': null,
    };

BookerApiClient _apiClient(
  Future<http.Response> Function(http.Request) handler, {
  String baseUrl = 'http://test.invalid',
}) {
  final httpClient = BookerHttpClient(
    baseUrl: baseUrl,
    client: MockClient(handler),
  );
  return BookerApiClient(http: httpClient, deviceToken: () async => _token);
}

Future<Directory> _tempDir() =>
    Directory.systemTemp.createTemp('orderbooker-live-data-test-');

void main() {
  // Correction 2 (2026-12-05): the maps API key is gone entirely —
  // the map is keyless OpenStreetMap, so there is no key to
  // round-trip through secure storage anymore. The keyless map
  // itself is covered by test/map_test.dart.
  group('BookerHttpClient transport / auth errors', () {
    test('unconfigured client fails visibly, never silently', () async {
      final client = BookerHttpClient(baseUrl: '');
      await expectLater(
        () => client.getJson('/api/booker/sync/state', _token),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.transportNotConfigured,
          ),
        ),
      );
    });

    test('401 maps to session_expired', () async {
      final api = _apiClient(
        (request) async =>
            http.Response('{"message":"Unauthenticated."}', 401),
      );
      await expectLater(
        () => api.fetchSyncState(),
        throwsA(
          isA<BookerHttpFailure>().having(
            (e) => e.code,
            'code',
            BookerErrorCodes.sessionExpired,
          ),
        ),
      );
    });

    test('422 maps to validation_failed with field errors', () async {
      final api = _apiClient(
        (request) async => http.Response(
          '{"message":"The given data was invalid.","errors":'
          '{"name":["The shop name is required."]}}',
          422,
        ),
      );
      try {
        await api.createShop(name: '');
        fail('expected a validation failure');
      } on BookerHttpFailure catch (e) {
        expect(e.code, BookerErrorCodes.validationFailed);
        expect(e.errors?['name'], ['The shop name is required.']);
      }
    });
  });

  group('Catalogue full pull + pagination', () {
    test('pages through to the total with 0 duplicate ids', () async {
      final seenPages = <int>[];
      final api = _apiClient((request) async {
        final page = int.parse(request.url.queryParameters['page']!);
        seenPages.add(page);
        expect(request.url.queryParameters['per_page'], '100');
        if (page == 1) {
          return http.Response(
            _pageJson(
              [_productJson(id: 1, name: 'Alpha'), _productJson(id: 2, name: 'Beta')],
              page: 1,
              lastPage: 2,
              total: 3,
            ),
            200,
          );
        }
        return http.Response(
          _pageJson(
            [_productJson(id: 3, name: 'Gamma')],
            page: 2,
            lastPage: 2,
            total: 3,
          ),
          200,
        );
      });
      final result = await api.fetchFullCatalogue();
      expect(seenPages, [1, 2]);
      expect(result.items.length, 3);
      expect(result.total, 3);
      expect(result.duplicateIds, isEmpty);
      expect(result.complete, isTrue);
      expect(result.items.map((p) => p.id).toList(), ['1', '2', '3']);
    });

    test('a duplicate id across pages is dropped and reported', () async {
      final api = _apiClient((request) async {
        final page = int.parse(request.url.queryParameters['page']!);
        if (page == 1) {
          return http.Response(
            _pageJson(
              [_productJson(id: 1, name: 'Alpha'), _productJson(id: 2, name: 'Beta')],
              page: 1,
              lastPage: 2,
              total: 3,
            ),
            200,
          );
        }
        return http.Response(
          _pageJson(
            [_productJson(id: 2, name: 'Beta again')],
            page: 2,
            lastPage: 2,
            total: 3,
          ),
          200,
        );
      });
      final result = await api.fetchFullCatalogue();
      expect(result.items.length, 2);
      expect(result.duplicateIds, ['2']);
      expect(result.complete, isFalse);
    });

    test('a meta-wrapped page still parses (defensive fallback)', () async {
      final api = _apiClient((request) async {
        return http.Response(
          jsonEncode({
            'data': [_productJson(id: 1, name: 'Alpha')],
            'links': {},
            'meta': {
              'current_page': 1,
              'last_page': 1,
              'per_page': 100,
              'total': 1,
            },
          }),
          200,
        );
      });
      final result = await api.fetchFullCatalogue();
      expect(result.items.length, 1);
      expect(result.total, 1);
      expect(result.complete, isTrue);
    });

    test('delta sync sends since and merges changed rows by id', () async {
      var calls = 0;
      final api = _apiClient((request) async {
        calls++;
        final since = request.url.queryParameters['since'];
        if (calls == 1) {
          expect(since, isNull);
          return http.Response(
            _pageJson(
              [_productJson(id: 1, name: 'Alpha'), _productJson(id: 2, name: 'Beta')],
              page: 1,
              lastPage: 1,
              total: 2,
            ),
            200,
          );
        }
        expect(since, '2026-12-04 06:29:13');
        return http.Response(
          _pageJson(
            [_productJson(id: 2, name: 'Beta renamed')],
            page: 1,
            lastPage: 1,
            total: 1,
          ),
          200,
        );
      });
      final store = SyncStore(directory: await _tempDir());
      final repo = CatalogueRepository(api: api, store: store);
      final first = await repo.sync();
      expect(first.delta, isFalse);
      expect(repo.count, 2);
      final delta = await repo.sync();
      expect(delta.delta, isTrue);
      expect(delta.fetched, 0); // no new ids, one changed row
      expect(repo.count, 2);
      expect(repo.productById('2')?.name, 'Beta renamed');
      expect(repo.productById('1')?.name, 'Alpha');
    });
  });

  group('Product.fromJson — server shapes', () {
    test('customer override price wins and is labelled', () {
      final p = Product.fromJson(
        _productJson(id: 3116, name: 'PANADOL 500MG', packPrice: 700, priceSource: 'customer'),
      );
      expect(p.packPrice, 700);
      expect(p.priceSource, 'customer');
      expect(p.serverId, 3116);
      expect(p.id, '3116');
    });

    test('missing pack price is price-unknown, never invented', () {
      final p = Product.fromJson(
        _productJson(id: 9, name: 'NoPrice', packPrice: null),
      );
      expect(p.priceKnown, isFalse);
      expect(p.packPrice, 0);
    });

    test('pack_size 0 means pack information unavailable', () {
      final p = Product.fromJson(
        _productJson(id: 9, name: 'NoPack', packSize: 0),
      );
      expect(p.hasValidPack, isFalse);
      expect(p.packDefinition, 'Pack information unavailable');
      expect(p.stockState, StockState.packInvalid);
    });

    test('stock-state labels', () {
      expect(
        Product.fromJson(_productJson(id: 1, name: 'A', availablePacks: 33)).stockLabel,
        'Available: 33 packs',
      );
      expect(
        Product.fromJson(_productJson(id: 2, name: 'B', availablePacks: 3)).stockLabel,
        'Low stock: 3 packs',
      );
      expect(
        Product.fromJson(_productJson(id: 3, name: 'C', availablePacks: 0)).stockLabel,
        'Out of stock',
      );
      expect(
        Product.fromJson(
          _productJson(id: 4, name: 'D', availablePacks: 0, availableUnits: 0),
        ).stockLabel,
        'Out of stock',
      );
    });
  });

  group('CatalogueRepository.search (local, no network)', () {
    late CatalogueRepository repo;

    setUp(() async {
      final api = _apiClient((request) async {
        return http.Response(
          _pageJson(
            [
              _productJson(id: 1, name: 'Panadol 500MG', code: 'PAN-001', barcode: '111', formulation: 'Paracetamol', category: 'Tablets', brand: 'GSK'),
              _productJson(id: 2, name: 'Brufen 400MG', code: 'BRU-002', barcode: '222', formulation: 'Ibuprofen', category: 'Tablets', brand: 'Abbott'),
              _productJson(id: 3, name: 'Dettol Liquid', code: 'DET-003', barcode: '333', formulation: '', category: 'Personal Care', brand: 'Reckitt', availablePacks: 0, availableUnits: 0),
            ],
            page: 1,
            lastPage: 1,
            total: 3,
          ),
          200,
        );
      });
      repo = CatalogueRepository(api: api, store: SyncStore(directory: await _tempDir()));
      await repo.sync();
    });

    test('matches name, code, barcode, generic, brand, category', () {
      expect(repo.search(query: 'panadol').map((p) => p.id), ['1']);
      expect(repo.search(query: 'bru-002').map((p) => p.id), ['2']);
      expect(repo.search(query: '333').map((p) => p.id), ['3']);
      expect(repo.search(query: 'ibuprofen').map((p) => p.id), ['2']);
      expect(repo.search(query: 'abbott').map((p) => p.id), ['2']);
      expect(repo.search(query: 'PANADOL').map((p) => p.id), ['1']);
    });

    test('category, brand and stock filters compose', () {
      expect(
        repo.search(category: 'Personal Care').map((p) => p.id),
        ['3'],
      );
      expect(repo.search(brand: 'GSK').map((p) => p.id), ['1']);
      expect(
        repo.search(stock: StockFilter.outOfStock).map((p) => p.id),
        ['3'],
      );
      expect(
        repo.search(stock: StockFilter.inStock).map((p) => p.id),
        ['2', '1'], // name-sorted: Brufen before Panadol
      );
      expect(repo.search(query: 'zzz'), isEmpty);
      expect(
        repo.categories.map((c) => c.name).toList(),
        ['Personal Care', 'Tablets'],
      );
      expect(
        repo.brands.map((b) => b.name).toList(),
        ['Abbott', 'GSK', 'Reckitt'],
      );
    });

    test('sorts by name', () {
      expect(
        repo.search().map((p) => p.name).toList(),
        ['Brufen 400MG', 'Dettol Liquid', 'Panadol 500MG'],
      );
    });
  });

  group('ShopsRepository', () {
    test('list is exactly what the server returns (assigned only)', () async {
      final api = _apiClient((request) async {
        return http.Response(
          jsonEncode({
            'data': [
              _shopJson(id: 10, name: 'Assigned Shop', latitude: 33.6, longitude: 73.05),
              _shopJson(id: 11, name: 'Pending Shop', status: 'pending_approval'),
            ],
            'links': {},
            'current_page': 1, 'last_page': 1, 'per_page': 100, 'total': 2,
          }),
          200,
        );
      });
      final store = SyncStore(directory: await _tempDir());
      final repo = ShopsRepository(api: api, store: store);
      final shops = await repo.sync();
      expect(shops.map((s) => s.name), ['Assigned Shop', 'Pending Shop']);
      expect(shops.first.hasLocation, isTrue);
      expect(shops.first.latitude, 33.6);
      expect(shops.last.isPending, isTrue);
      expect(shops.last.approved, isFalse);
      // Cache round-trip: the same list loads back offline.
      final reloaded = ShopsRepository(api: api, store: store);
      expect(await reloaded.loadFromCache(), isTrue);
      expect(reloaded.shops.map((s) => s.id), ['10', '11']);
    });

    test('createShop 201 created (pending) vs 200 already exists', () async {
      var call = 0;
      final api = _apiClient((request) async {
        call++;
        if (request.method == 'POST') {
          if (call == 1) {
            return http.Response(
              jsonEncode({
                'shop': _shopJson(id: 20, name: 'New Shop', status: 'pending_approval'),
                'approval': {'id': 5, 'status': 'pending', 'requested_at': '2026-12-05', 'decided_at': null},
              }),
              201,
            );
          }
          return http.Response(
            jsonEncode({
              'shop': _shopJson(id: 10, name: 'Existing Shop'),
              'approval': null,
            }),
            200,
          );
        }
        return http.Response(
          jsonEncode({
            'data': [_shopJson(id: 20, name: 'New Shop', status: 'pending_approval')],
            'links': {},
            'current_page': 1, 'last_page': 1, 'per_page': 100, 'total': 1,
          }),
          200,
        );
      });
      final repo = ShopsRepository(
        api: api,
        store: SyncStore(directory: await _tempDir()),
      );
      final created = await repo.createShop(name: 'New Shop');
      expect(created.created, isTrue);
      expect(created.alreadyExists, isFalse);
      expect(created.shop.isPending, isTrue);
      expect(created.approvalId, 5);
      final existing = await repo.createShop(name: 'Existing Shop');
      expect(existing.created, isFalse);
      expect(existing.alreadyExists, isTrue);
      expect(existing.shop.name, 'Existing Shop');
    });
  });

  group('SyncStore', () {
    test('catalogue + shops + meta round-trip, clearAll wipes', () async {
      final dir = await _tempDir();
      final store = SyncStore(directory: dir);
      final product = Product.fromJson(_productJson(id: 1, name: 'Alpha'));
      await store.saveCatalogue(
        [product],
        customerId: 10,
        stockAsOf: '2026-12-05T10:00:00Z',
        catalogueVersion: '1:2026-12-04 06:29:13',
      );
      await store.saveShops([Shop.fromJson(_shopJson(id: 10, name: 'S'))]);
      await store.saveMeta(
        SyncMeta(
          catalogueVersion: '1:2026-12-04 06:29:13',
          shopsVersion: '1',
          lastSyncedAt: DateTime.utc(2026, 12, 5, 10),
        ),
      );
      final cached = await store.loadCatalogue();
      expect(cached?.products.single.name, 'Alpha');
      expect(cached?.customerId, 10);
      expect(cached?.catalogueVersion, '1:2026-12-04 06:29:13');
      expect((await store.loadShops())?.shops.single.name, 'S');
      final meta = await store.loadMeta();
      expect(meta?.catalogueUpdatedSince, '2026-12-04 06:29:13');
      await store.clearAll();
      expect(await store.loadCatalogue(), isNull);
      expect(await store.loadShops(), isNull);
      expect(await store.loadMeta(), isNull);
    });
  });

  group('AppState session expiry wipes the live cache', () {
    test('handleSessionExpired clears shops, catalogue and files', () async {
      final dir = await _tempDir();
      final store = SyncStore(directory: dir);
      await store.saveCatalogue(
        [Product.fromJson(_productJson(id: 1, name: 'Alpha'))],
      );
      await store.saveShops([Shop.fromJson(_shopJson(id: 10, name: 'S'))]);
      final state = AppState(syncStore: store);
      await state.loadCachedData();
      expect(state.catalogueRepo.count, 1);
      expect(state.shops.length, 1);
      await state.handleSessionExpired();
      expect(state.catalogueRepo.count, 0);
      expect(state.shops, isEmpty);
      expect(state.paired, isFalse);
      expect(await store.loadCatalogue(), isNull);
    });
  });
}
